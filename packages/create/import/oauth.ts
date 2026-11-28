import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { z } from "zod";

import { loopbackSignIn } from "./loopback.ts";

/**
 * Signing in to a workspace the way an MCP client does: self-registration
 * (RFC 7591) with a loopback redirect, the authorization code flow with
 * PKCE, a token for the workspace's /mcp resource (which its /api accepts),
 * and refresh tokens. Tokens are kept in ~/.config/open-workspace so a
 * long or resumed import does not sign in again.
 */

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

const metadataSchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  registration_endpoint: z.string().optional(),
  scopes_supported: z.array(z.string()).optional(),
});

type Metadata = z.infer<typeof metadataSchema>;

const storedTokenSchema = z.object({
  clientId: z.string(),
  accessToken: z.string(),
  refreshToken: z.string().optional(),
  expiresAt: z.number(),
  scope: z.string(),
});

type StoredToken = z.infer<typeof storedTokenSchema>;

const storeSchema = z.record(z.string(), storedTokenSchema);

/** An OAuth error response (RFC 6749 section 5.2); every field is optional so any body parses. */
const oauthErrorSchema = z.object({
  error: z.string().optional(),
  error_description: z.string().optional(),
});

/** A successful token response (RFC 6749 section 5.1). */
const tokenResponseSchema = z.object({
  access_token: z.string(),
  refresh_token: z.string().optional(),
  expires_in: z.coerce.number().optional(),
  scope: z.string().optional(),
});

type TokenResponse = z.infer<typeof tokenResponseSchema>;

const registrationSchema = z.object({ client_id: z.string().min(1) });

/** Why the authorization server refused: its error description, its error code, or the HTTP status. */
async function refusal(response: Response) {
  // A refusal need not have a JSON body; then only the status explains it.
  const body = oauthErrorSchema.safeParse(
    await response.json().catch(() => null)
  );

  const error = body.success ? body.data : {};

  return error.error_description ?? error.error ?? response.status;
}

/** A token response, or an error that says why the server refused (`what` names the step). */
async function tokenResponse(response: Response, what: string) {
  if (!response.ok) {
    throw new Error(`${what}: ${await refusal(response)}`);
  }

  const body = tokenResponseSchema.safeParse(await response.json());

  if (!body.success) {
    throw new Error(`${what}: the token response is malformed`);
  }

  return body.data;
}

/** The sign-in can't go on (a refused token that can't be refreshed): every request would fail, so the run ends. */
export class SignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignInError";
  }
}

export type TokenSource = {
  /** A current access token. */
  token(): Promise<string>;
  /**
   * A new access token after the workspace refused `rejected`; when
   * another request refreshed it since, the newer one.
   */
  refresh(rejected?: string): Promise<string>;
  /** The scopes the workspace granted. */
  readonly scopes: string[];
};

/** An access token given on the command line; it cannot be refreshed. */
export class StaticToken implements TokenSource {
  constructor(
    private readonly value: string,
    readonly scopes: string[] = []
  ) {}
  token() {
    return Promise.resolve(this.value);
  }
  refresh() {
    return Promise.reject(
      new SignInError(
        "The access token was refused; pass a new --token or sign in without one"
      )
    );
  }
}

/** Where a session keeps its token, read again before each refresh. */
type TokenStore = {
  load(): StoredToken | undefined;
  save(token: StoredToken): void;
  /** Runs `task` while no other process refreshes from this store. */
  locked<T>(task: () => Promise<T>): Promise<T>;
};

/** A lock older than this was left by a process that ended mid-refresh. */
const STALE_LOCK_MS = 60_000;

const existsError = z.object({ code: z.literal("EEXIST") });

/**
 * Runs `task` holding `<path>.lock`, which only one process can create
 * (O_EXCL): two imports refreshing at once would both send the same
 * refresh token, and the workspace takes the second use as theft.
 */
async function withFileLock<T>(path: string, task: () => Promise<T>) {
  const lock = `${path}.lock`;
  mkdirSync(dirname(path), { recursive: true });

  for (;;) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      break;
    } catch (error) {
      if (!existsError.safeParse(error).success) throw error;
    }

    const heldSince = statSync(lock, { throwIfNoEntry: false })?.mtimeMs;

    if (heldSince !== undefined && Date.now() - heldSince > STALE_LOCK_MS) {
      rmSync(lock, { force: true });
      continue;
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- waits for the other process's refresh
    await Bun.sleep(25);
  }

  try {
    return await task();
  } finally {
    rmSync(lock, { force: true });
  }
}

export function defaultCredentialsPath() {
  return join(
    process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"),
    "open-workspace",
    "credentials.json"
  );
}

/** The stored tokens; a missing, unreadable or malformed file is an empty store (tokens are only a cache). */
function readStore(path: string) {
  try {
    const store = storeSchema.safeParse(
      JSON.parse(readFileSync(path, "utf-8"))
    );

    return store.success ? store.data : {};
  } catch {
    return {};
  }
}

function writeStore(path: string, store: Record<string, StoredToken>) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(store, null, 2), { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** Opens a URL in the default browser, best effort. */
export function openInBrowser(url: string) {
  const command =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? // Not through cmd: its parser splits the URL at "&".
          ["rundll32", "url.dll,FileProtocolHandler", url]
        : ["xdg-open", url];

  try {
    Bun.spawn(command, { stdout: "ignore", stderr: "ignore" });
  } catch {
    // The URL is printed too.
  }
}

export type LoginOptions = {
  /** The workspace's origin, e.g. https://mail.acme.com. */
  workspace: string;
  scopes: string[];
  /** Module permissions to request only when the destination advertises them. */
  optionalScopes?: string[];
  fetch?: Fetch;
  /** Shows the sign-in page; defaults to printing the URL and opening the browser. */
  openBrowser?: (url: string) => void | Promise<void>;
  /** Where tokens are kept; null keeps them in memory only. */
  credentialsPath?: string | null;
  /** Sign in again even with a stored token. */
  fresh?: boolean;
  log?: (message: string) => void;
};

export class OAuthSession implements TokenSource {
  private constructor(
    private stored: StoredToken,
    private readonly metadata: Metadata,
    private readonly resource: string,
    private readonly fetchImpl: Fetch,
    private readonly store: TokenStore
  ) {}

  get scopes() {
    return this.stored.scope.split(/\s+/u).filter(Boolean);
  }

  /** The refresh in flight, which every request that needs one shares. */
  private refreshing: Promise<string> | null = null;

  token() {
    if (Date.now() < this.stored.expiresAt - 30_000) {
      return Promise.resolve(this.stored.accessToken);
    }

    return this.refresh();
  }

  /**
   * One refresh at a time: the workspace rotates the refresh token and
   * takes a second use of the old one as theft, ending the whole sign-in.
   */
  refresh(rejected?: string) {
    if (rejected !== undefined && rejected !== this.stored.accessToken) {
      return Promise.resolve(this.stored.accessToken);
    }

    // Another process refreshing from the same store waits for the lock,
    // then reads what this one saved.
    this.refreshing ??= this.store
      .locked(() => this.exchange(rejected))
      .finally(() => {
        this.refreshing = null;
      });

    return this.refreshing;
  }

  private async exchange(rejected?: string) {
    // Another import signed in with the same stored sign-in may have
    // refreshed it since: its refresh token is the one that works now (the
    // old one, used again, would end the sign-in for both), and its access
    // token may still do.
    const latest = this.store.load();

    if (latest && latest.refreshToken !== this.stored.refreshToken) {
      this.stored = latest;

      if (
        latest.accessToken !== rejected &&
        Date.now() < latest.expiresAt - 30_000
      ) {
        return latest.accessToken;
      }
    }

    if (!this.stored.refreshToken) {
      throw new SignInError(
        "The sign-in expired; run the command again to sign in"
      );
    }

    const response = await this.fetchImpl(this.metadata.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: this.stored.refreshToken,
        client_id: this.stored.clientId,
        resource: this.resource,
      }),
    });

    // The workspace's own refusal ends the sign-in; a bad moment (a 5xx,
    // the network) may pass, and the request that needed it is retried.
    if (response.status >= 400 && response.status < 500) {
      throw new SignInError(
        `Could not refresh the sign-in: ${await refusal(response)}; run the command again to sign in`
      );
    }

    const body = await tokenResponse(response, "Could not refresh the sign-in");
    this.stored = tokenFrom(this.stored.clientId, body, this.stored);
    this.store.save(this.stored);

    return this.stored.accessToken;
  }

  /** A signed-in session: a stored one that still refreshes, else a browser sign-in. */
  static async login(options: LoginOptions) {
    const fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    const log = options.log ?? ((message) => console.error(message));
    const { origin } = new URL(options.workspace);

    const metadataResponse = await fetchImpl(
      `${origin}/.well-known/oauth-authorization-server`
    );

    if (!metadataResponse.ok) {
      throw new Error(
        `${origin} does not look like an OpenWorkspace (no OAuth metadata)`
      );
    }

    const parsedMetadata = metadataSchema.safeParse(
      await metadataResponse.json()
    );

    if (!parsedMetadata.success) {
      throw new Error(`${origin} published malformed OAuth metadata`);
    }

    const metadata = parsedMetadata.data;

    // Its endpoints are the workspace's own: the browser opens one, and a
    // URL elsewhere (another host, file:) is never followed.
    const elsewhere = [
      metadata.authorization_endpoint,
      metadata.token_endpoint,
      metadata.registration_endpoint,
    ].find((endpoint) => endpoint && URL.parse(endpoint)?.origin !== origin);

    if (elsewhere) {
      throw new Error(
        `${origin} published an OAuth endpoint elsewhere (${elsewhere})`
      );
    }

    const resource = `${origin}/mcp`;

    const scopes = [
      ...options.scopes,
      ...(options.optionalScopes ?? []).filter((scope) =>
        metadata.scopes_supported?.includes(scope)
      ),
    ];

    const key = `${origin} ${scopes.toSorted().join(" ")}`;

    const path =
      options.credentialsPath === undefined
        ? defaultCredentialsPath()
        : options.credentialsPath;

    const store: TokenStore = {
      load: () => (path ? readStore(path)[key] : undefined),
      save: (token) => {
        if (path) writeStore(path, { ...readStore(path), [key]: token });
      },
      locked: (task) => (path ? withFileLock(path, task) : task()),
    };

    const stored = options.fresh ? undefined : store.load();

    if (stored) {
      const session = new OAuthSession(
        stored,
        metadata,
        resource,
        fetchImpl,
        store
      );

      try {
        await session.token();

        return session;
      } catch {
        // Fall through to a new sign-in.
      }
    }

    const registrationEndpoint = metadata.registration_endpoint;

    if (!registrationEndpoint) {
      throw new Error(`${origin} does not let apps register themselves`);
    }

    let clientId = "";

    const { code, redirectUri, verifier } = await loopbackSignIn({
      what: "Sign-in",
      path: "/callback",
      issuer: metadata.issuer,
      prompt: `Sign in to ${origin} in your browser:`,
      openBrowser: options.openBrowser ?? openInBrowser,
      log,
      // The importer registers itself for this redirect, then asks.
      authorizeUrl: async (redirect) => {
        clientId = await registerImporter(
          fetchImpl,
          registrationEndpoint,
          redirect,
          scopes
        );

        const url = new URL(metadata.authorization_endpoint);
        url.searchParams.set("client_id", clientId);
        url.searchParams.set("scope", scopes.join(" "));
        url.searchParams.set("resource", resource);

        return url;
      },
    });

    const exchanged = await fetchImpl(metadata.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        client_id: clientId,
        resource,
      }),
    });

    const body = await tokenResponse(exchanged, "Sign-in failed");
    const token = tokenFrom(clientId, body);
    store.save(token);

    return new OAuthSession(token, metadata, resource, fetchImpl, store);
  }
}

/** Registers the importer (RFC 7591) for `redirectUri`; its client id. */
async function registerImporter(
  fetchImpl: Fetch,
  endpoint: string,
  redirectUri: string,
  scopes: string[]
) {
  const registration = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "OpenWorkspace import",
      redirect_uris: [redirectUri],
      scope: scopes.join(" "),
    }),
  });

  if (!registration.ok) {
    throw new Error(
      `Could not register the importer: ${await refusal(registration)}`
    );
  }

  const registered = registrationSchema.safeParse(await registration.json());

  if (!registered.success) {
    throw new Error(
      `Could not register the importer: ${registration.status} without a client_id`
    );
  }

  return registered.data.client_id;
}

function tokenFrom(
  clientId: string,
  body: TokenResponse,
  previous?: StoredToken
) {
  return {
    clientId,
    accessToken: body.access_token,
    refreshToken: body.refresh_token ?? previous?.refreshToken,
    expiresAt: Date.now() + (body.expires_in ?? 600) * 1000,
    scope: body.scope ?? previous?.scope ?? "",
  };
}
