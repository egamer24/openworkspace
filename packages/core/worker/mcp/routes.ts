import type { AuthInfo } from "@modelcontextprotocol/server";
import { Hono } from "hono";
import { z } from "zod";

import { bearerToken, mcpResources } from "../auth/middleware";
import { createDb } from "../db/client";
import type { AppEnv } from "../env";
import { apiError } from "../lib/http";
import { workspaceModules } from "../modules";
import {
  authenticateAccessToken,
  protectedResourceMetadataUrl,
} from "../oidc/mcp-clients";
import { suggestedScopes } from "../oidc/scopes";
import { AccountApiClient } from "./account-client";

/**
 * The MCP SDK, the server and the modules' tools, loaded with the first MCP
 * request: they are large and most of a workspace's requests are not MCP.
 */
function loadMcp() {
  return Promise.all([
    import("@modelcontextprotocol/server"),
    import("./server"),
    Promise.all(
      workspaceModules().flatMap((module) =>
        module.mcpTools ? [module.mcpTools()] : []
      )
    ),
  ]);
}

/** Requests of the Events extension that name their event in `Mcp-Name`. */
const NAMED_EVENT_METHODS = new Set([
  "events/poll",
  "events/stream",
  "events/subscribe",
  "events/unsubscribe",
]);

const eventRequestSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  params: z.object({ name: z.unknown() }).optional(),
});

/** An `Mcp-Name` value, decoded from its `=?base64?...?=` form when it has one. */
function headerValue(value: string) {
  const encoded = /^=\?base64\?(.*)\?=$/u.exec(value.trim())?.[1];

  if (encoded === undefined) return value.trim();

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.fromBase64(encoded)
    );
  } catch {
    return null;
  }
}

/**
 * An Events request whose `Mcp-Name` header does not name the event in its
 * body, answered 400 `HeaderMismatch` as the Streamable HTTP transport
 * requires (the MCP SDK checks only core methods).
 */
async function eventHeaderMismatch(request: Request) {
  const method = request.headers.get("mcp-method");

  if (!method || !NAMED_EVENT_METHODS.has(method)) return null;

  let body: z.infer<typeof eventRequestSchema>;

  try {
    body = eventRequestSchema.parse(await request.clone().json());
  } catch {
    // Not one request: the SDK answers it.
    return null;
  }

  const header = request.headers.get("mcp-name");

  if (header !== null && headerValue(header) === body.params?.name) {
    return null;
  }

  return Response.json(
    {
      jsonrpc: "2.0",
      id: body.id ?? null,
      error: {
        code: -32_020,
        message: "HeaderMismatch",
        data: { reason: "Mcp-Name must name the event in params.name" },
      },
    },
    { status: 400 }
  );
}

export const mcpRoutes = new Hono<AppEnv>().all("/", async (c) => {
  const origin = c.req.header("origin");
  const requestOrigin = new URL(c.req.url).origin;

  if (origin && origin !== requestOrigin) {
    return apiError(c, 403, "FORBIDDEN", "Cross-origin MCP request rejected");
  }

  const token = bearerToken(c.req.raw);

  const identity = token
    ? await authenticateAccessToken(createDb(c.env.DB), token, mcpResources(c))
    : null;

  if (!token || !identity) {
    // RFC 6750 / RFC 9728: point the client at the metadata so it can sign in.
    c.header(
      "www-authenticate",
      [
        `Bearer resource_metadata="${protectedResourceMetadataUrl(requestOrigin)}"`,
        `scope="${suggestedScopes().join(" ")}"`,
        ...(token ? ['error="invalid_token"'] : []),
      ].join(", ")
    );

    return apiError(
      c,
      401,
      "UNAUTHORIZED",
      token
        ? "The access token is invalid or expired"
        : "Sign in with OAuth to use this MCP server"
    );
  }

  const authInfo: AuthInfo = {
    token,
    clientId: identity.clientId,
    scopes: identity.scopes,
    extra: {
      userId: identity.user.id,
      role: identity.user.role,
    },
  };

  const mismatch = await eventHeaderMismatch(c.req.raw);

  if (mismatch) return mismatch;

  const api = new AccountApiClient(c.env, c.executionCtx, token, requestOrigin);

  const [{ createMcpHandler }, { createAccountMcpServer }, moduleTools] =
    await loadMcp();

  const handler = createMcpHandler(
    ({ era }) =>
      createAccountMcpServer({
        api,
        scopes: identity.scopes,
        moduleTools,
        events:
          era === "modern"
            ? {
                env: c.env,
                principal: {
                  userId: identity.user.id,
                  clientId: identity.clientId,
                },
                scopes: identity.scopes,
                token: {
                  hash: identity.tokenHash,
                  expiresAt: identity.expiresAt,
                },
              }
            : undefined,
      }),
    {
      legacy: "stateless",
      onerror: (error) => console.error("MCP request failed", error),
    }
  );

  return handler.fetch(c.req.raw, { authInfo });
});
