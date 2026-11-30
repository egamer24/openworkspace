import { z } from "zod";

import type { RestoreBody } from "./backup-snapshot.ts";
import { SignInError } from "./oauth.ts";
import type { Fetch, TokenSource } from "./oauth.ts";
import { importTargetSchema } from "./protocol.ts";
import type { ImportItem, ImportTarget } from "./protocol.ts";

export class WorkspaceError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string
  ) {
    super(message);
    this.name = "WorkspaceError";
  }
}

export function isSignInFailure(cause: unknown) {
  return (
    cause instanceof SignInError ||
    (cause instanceof WorkspaceError && cause.status === 401)
  );
}

/**
 * What a failed request means for an import, the same for every source:
 * `fatal` ends the run (every item would fail the same way: the sign-in,
 * the permission, the mailbox gone), `retry` may pass (the network, rate
 * limits, a bad moment), `item` is this one item's.
 */
export function failureKind(cause: unknown) {
  if (isSignInFailure(cause)) return "fatal";

  if (!(cause instanceof WorkspaceError)) return "retry";

  if ([403, 404].includes(cause.status)) return "fatal";

  return cause.status === 429 || cause.status >= 500 ? "retry" : "item";
}

/**
 * Runs `attempt` until it succeeds, trying again a failure that may pass
 * up to `retries` times with growing waits; any other failure, or the last
 * one, is thrown (`failureKind` says which ends the run).
 */
export async function sendWithRetry<T>(
  attempt: () => Promise<T>,
  {
    retries = 6,
    backoff = (tried: number) => Math.min(30_000, 1000 * 2 ** (tried - 1)),
  }: { retries?: number; backoff?: (attempt: number) => number } = {}
) {
  for (let tried = 1; ; tried += 1) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- a retry waits for the attempt before it
      return await attempt();
    } catch (error) {
      if (failureKind(error) !== "retry" || tried > retries) throw error;
      // oxlint-disable-next-line eslint/no-await-in-loop -- see above
      await Bun.sleep(backoff(tried));
    }
  }
}

export type ImportResult =
  | {
      status: "imported";
      id: string;
      conversationId: string;
      folderSkipped: string | null;
    }
  | { status: "duplicate"; id: string; conversationId: string };

/** The workspace's HTTP API, signed in with an OAuth token. */
export class Workspace {
  readonly origin: string;
  private importMailboxes?: ImportTarget[];

  constructor(
    workspace: string,
    private readonly auth: TokenSource,
    private readonly fetchImpl: Fetch = (input, init) => fetch(input, init)
  ) {
    this.origin = new URL(workspace).origin;
  }

  /**
   * A request with the token; a refused token is refreshed once. A body
   * that is a stream comes from `openBody`, opened again for that retry.
   */
  async request(
    path: string,
    init: RequestInit = {},
    openBody?: () => ReadableStream<Uint8Array>
  ) {
    const send = (token: string) => {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${token}`);

      return this.fetchImpl(`${this.origin}${path}`, {
        ...init,
        headers,
        body: openBody ? openBody() : init.body,
      });
    };

    const token = await this.auth.token();
    const response = await send(token);

    if (response.status !== 401) return response;
    await response.body?.cancel();

    return send(await this.auth.refresh(token));
  }

  /** The API's JSON answer parsed with `schema`, or a WorkspaceError with its message. */
  async json<Schema extends z.ZodType>(
    path: string,
    schema: Schema,
    init: JsonRequest = {}
  ) {
    return parse(await this.send(path, init), schema);
  }

  /** A request whose answer only needs to be a success; else a WorkspaceError. */
  async call(path: string, init: JsonRequest = {}) {
    await parse(await this.send(path, init), z.unknown());
  }

  private send(path: string, init: JsonRequest) {
    const { raw } = init;

    if (raw) {
      // Its length up front: the workspace reads an object's size from it.
      return this.request(
        path,
        {
          method: init.method ?? "POST",
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(raw.size),
          },
        },
        raw.stream
      );
    }

    return this.request(path, {
      method: init.method ?? "GET",
      headers:
        init.body === undefined ? {} : { "content-type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  }

  importTargets() {
    return this.json(
      "/api/mail/import/mailboxes",
      z.object({ mailboxes: z.array(importTargetSchema) })
    ).then((body) => body.mailboxes);
  }

  /** A mailbox this sign-in may import into, by id or address. */
  async importTarget(idOrAddress: string) {
    const wanted = idOrAddress.trim().toLowerCase();
    this.importMailboxes ??= await this.importTargets();
    const targets = this.importMailboxes;

    const target = targets.find(
      (item) =>
        item.id.toLowerCase() === wanted ||
        item.address.toLowerCase() === wanted
    );

    if (!target) {
      throw new Error(
        `You may not import into ${idOrAddress} (or it does not exist). You may import into: ${
          targets.map((item) => item.address).join(", ") || "no mailbox"
        }`
      );
    }

    return target;
  }

  async importMessage(mailboxId: string, item: ImportItem) {
    const query = new URLSearchParams({
      sourceId: item.sourceId,
      placement: item.placement,
    });

    if (item.folder) query.set("folder", item.folder);

    if (item.seen) query.set("seen", "1");

    if (item.thread) query.set("thread", item.thread);

    if (item.receivedAt !== undefined) {
      query.set("receivedAt", String(item.receivedAt));
    }

    if (item.direction) query.set("direction", item.direction);

    const response = await this.request(
      `/api/mail/import/mailboxes/${encodeURIComponent(mailboxId)}/messages?${query}`,
      {
        method: "POST",
        headers: { "content-type": "message/rfc822" },
        body: item.raw,
      }
    );

    const body = await parse(response, importResponseSchema);

    return body.duplicate
      ? {
          status: "duplicate",
          id: body.id,
          conversationId: body.conversationId,
        }
      : {
          status: "imported",
          id: body.id,
          conversationId: body.conversationId,
          folderSkipped: body.folderSkipped ?? null,
        };
  }

  finishImport(mailboxId: string) {
    return this.json(
      `/api/mail/import/mailboxes/${encodeURIComponent(mailboxId)}/finish`,
      z.object({ version: z.number() }),
      { method: "POST" }
    );
  }
}

type JsonRequest = {
  method?: string;
  body?: unknown;
  /** Bytes sent as they are, read as they go, instead of a JSON `body`. */
  raw?: RestoreBody;
};

const importResponseSchema = z.object({
  duplicate: z.boolean(),
  id: z.string(),
  conversationId: z.string(),
  folderSkipped: z.string().nullish(),
});

/** The API's error envelope; anything else (a proxy's error page) leaves it empty. */
const errorSchema = z.object({
  error: z
    .object({ code: z.string().optional(), message: z.string().optional() })
    .optional(),
});

type JsonValue = z.core.util.JSONType;

function parseJson(text: string) {
  try {
    const value: JsonValue = JSON.parse(text);

    return value;
  } catch {
    // Not JSON: a proxy's or the platform's error page.
    return undefined;
  }
}

async function parse<Schema extends z.ZodType>(
  response: Response,
  schema: Schema
) {
  const text = await response.text();
  const json = parseJson(text);

  if (!response.ok) {
    const envelope = errorSchema.safeParse(json);
    const error = envelope.success ? envelope.data.error : undefined;

    throw new WorkspaceError(
      response.status,
      error?.message ?? (text.slice(0, 200) || response.statusText),
      error?.code
    );
  }

  const body = schema.safeParse(json);

  if (!body.success) {
    throw new WorkspaceError(
      response.status,
      `Unexpected answer from ${response.url || "the workspace"}: ${z.prettifyError(body.error)}`
    );
  }

  return body.data;
}
