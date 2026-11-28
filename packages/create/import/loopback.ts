/**
 * The one browser sign-in the CLI makes, for the workspace and for Google
 * alike: the authorization code flow with PKCE (RFC 7636) and a loopback
 * redirect (RFC 8252), its answer checked (an error, the state, the issuer
 * per RFC 9207), and given up after a while.
 */

/** How long the browser has to come back. */
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;

function base64Url(bytes: Uint8Array) {
  return Buffer.from(bytes).toString("base64url");
}

export type LoopbackSignInOptions = {
  /** Names the sign-in in messages, e.g. "Sign-in" or "Google sign-in". */
  what: string;
  /** The redirect's path at 127.0.0.1, e.g. "/callback". */
  path: string;
  /**
   * The authorization URL for this redirect URI, with the request's own
   * parameters (client_id, scope…); the PKCE, state, redirect and
   * response type are added here.
   */
  authorizeUrl: (redirectUri: string) => Promise<URL>;
  /** The issuer the answer must name, when it names one. */
  issuer: string;
  /** What to say before the browser opens; the URL follows. */
  prompt: string;
  openBrowser: (url: string) => void | Promise<void>;
  log: (message: string) => void;
  timeoutMs?: number;
};

/** Signs in in the browser; the code to exchange, with its redirect URI and PKCE verifier. */
export async function loopbackSignIn(options: LoopbackSignInOptions) {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));

  const challenge = base64Url(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))
    )
  );

  const state = base64Url(crypto.getRandomValues(new Uint8Array(16)));
  let receive!: (params: URLSearchParams) => void;

  const callback = new Promise<URLSearchParams>((resolve) => {
    receive = resolve;
  });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);

      if (url.pathname !== options.path) {
        return new Response("Not found", { status: 404 });
      }

      receive(url.searchParams);

      return new Response(
        url.searchParams.has("error")
          ? `${options.what} was not completed. You can close this tab.`
          : "Signed in. You can close this tab and return to the terminal.",
        { headers: { "content-type": "text/plain; charset=utf-8" } }
      );
    },
  });

  let timer: Timer | undefined;

  try {
    const redirectUri = `http://127.0.0.1:${server.port}${options.path}`;
    const url = await options.authorizeUrl(redirectUri);

    for (const [name, value] of Object.entries({
      response_type: "code",
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
    })) {
      url.searchParams.set(name, value);
    }

    options.log(`${options.prompt}\n  ${url}`);
    await options.openBrowser(url.toString());

    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `${options.what} timed out: the browser did not come back; run the command again`
            )
          ),
        options.timeoutMs ?? SIGN_IN_TIMEOUT_MS
      );
    });

    const params = await Promise.race([callback, timeout]);
    const error = params.get("error");

    if (error) {
      throw new Error(
        `${options.what} failed: ${params.get("error_description") ?? error}`
      );
    }

    if (params.get("state") !== state) {
      throw new Error(
        `${options.what} failed: the response does not match this request`
      );
    }

    const iss = params.get("iss");

    if (iss !== null && iss !== options.issuer) {
      throw new Error(
        `${options.what} failed: the response came from another issuer`
      );
    }

    const code = params.get("code");

    if (!code) throw new Error(`${options.what} failed: no code came back`);

    return { code, redirectUri, verifier };
  } finally {
    clearTimeout(timer);
    server.stop(true);
  }
}
