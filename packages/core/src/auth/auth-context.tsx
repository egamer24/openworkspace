import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect } from "react";
import type { ReactNode } from "react";

import type { AccessLinkKind } from "../../shared/auth";
import { api, responseJson } from "../lib/api";
import type { SuccessfulResponse } from "../lib/api";
import {
  beforeSignOut,
  prefetchModules,
  seedModules,
  signInParts,
} from "../modules";
import type { ClientModule } from "../modules";
import { prefetchScreen } from "../screens";

export type Bootstrap = SuccessfulResponse<
  Awaited<ReturnType<typeof api.api.bootstrap.$get>>
>;

type ServerCreationOptions = SuccessfulResponse<
  Awaited<ReturnType<typeof api.api.auth.bootstrap.options.$post>>
>["options"];

type ServerRequestOptions = SuccessfulResponse<
  Awaited<ReturnType<typeof api.api.auth.login.options.$post>>
>["options"];

/*
 * The passkey ceremonies, with the browser package loaded on first use.
 *
 * The options are as the server sent them. Hono types a JSON body from
 * @simplewebauthn/server's option types, whose `extensions` may hold binary
 * PRF inputs that can't cross JSON. The server only ever sends `credProps`
 * (which @simplewebauthn/server adds to every registration), so that is all
 * that is passed on.
 */
function jsonExtensions(extensions: { credProps?: boolean } | undefined) {
  return extensions?.credProps === undefined
    ? undefined
    : { credProps: extensions.credProps };
}

async function registerPasskey(options: ServerCreationOptions) {
  const { startRegistration } = await import("@simplewebauthn/browser");
  const { extensions, ...rest } = options;

  return startRegistration({
    optionsJSON: { ...rest, extensions: jsonExtensions(extensions) },
  });
}

async function authenticateWithPasskey(options: ServerRequestOptions) {
  const { startAuthentication } = await import("@simplewebauthn/browser");
  const { extensions, ...rest } = options;

  return startAuthentication({
    optionsJSON: { ...rest, extensions: jsonExtensions(extensions) },
  });
}

type AuthState = Omit<Bootstrap, "ok" | "modules" | "deviceBinding"> & {
  /** Signed in, but this browser didn't bind the session to the device as the workspace requires. */
  deviceBindingRequired: boolean;
};

export const DEVICE_BINDING_REQUIRED =
  "This workspace keeps you signed in only where the browser binds the session to the device, such as Chrome on a computer with a security chip (TPM). Sign in from one of those.";

/**
 * Waits while the browser binds the new session to the device, where the
 * workspace requires it; false when it didn't. The server stops waiting
 * after a few seconds.
 */
async function deviceBindingSettled() {
  for (;;) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one check after the other
    const response = await api.api.bootstrap.$get({ query: {} });
    // oxlint-disable-next-line eslint/no-await-in-loop -- this check's answer
    const { deviceBinding } = await responseJson(response);

    if (deviceBinding !== "pending") return deviceBinding !== "required";

    // oxlint-disable-next-line eslint/no-await-in-loop -- waiting before the next check
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 1000);
    });
  }
}

type ReauthenticationRequest =
  | { kind: "oidc"; requestId: string }
  | { kind: "saml"; requestId: string };

type AuthContextValue = AuthState & {
  loading: boolean;
  error: Error | null;
  retry: () => Promise<void>;
  bootstrap: (
    input: { name: string; email: string },
    mock?: boolean
  ) => Promise<void>;
  login: (mock?: boolean) => Promise<void>;
  reauthenticate: (
    request: ReauthenticationRequest,
    mock?: boolean
  ) => Promise<string>;
  logout: () => Promise<void>;
  completeAccessLink: (kind: AccessLinkKind, token: string) => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | null>(null);
const AFTER_SIGN_IN_RETRY_DELAYS_MS = [0, 1000, 5000] as const;

function clearAccountQueries(queryClient: QueryClient) {
  queryClient.removeQueries({
    predicate: (query) => query.queryKey[0] !== "auth-state",
  });
}

/** The account a bootstrap response is for: `null` when no one is signed in. */
function bootstrapAccountId(data: Bootstrap) {
  return data.authenticated ? (data.user?.id ?? null) : null;
}

/**
 * Gets the query cache ready for the account `next` is for, before the app
 * sees it: drops the previous account's queries when it changed (not on the
 * first check) and seeds the startup data the modules loaded for the URL, so
 * no screen fetches what the seed has.
 */
function prepareAccountQueries(
  queryClient: QueryClient,
  previous: Bootstrap | undefined,
  next: Bootstrap
) {
  const accountId = bootstrapAccountId(next);

  if (previous && bootstrapAccountId(previous) === accountId) return;

  if (previous) clearAccountQueries(queryClient);

  if (accountId && next.modules) seedModules(queryClient, next.modules);
}

type AfterSignInAttempt = "done" | "inactive" | { error: unknown };

async function attemptAfterSignIn(
  module: ClientModule,
  delayMs: number,
  isActive: () => boolean
) {
  if (delayMs) {
    await new Promise((resolve) => {
      setTimeout(resolve, delayMs);
    });
  }

  if (!isActive()) return "inactive";

  try {
    await module.afterSignIn?.();

    return "done";
  } catch (error) {
    return { error } satisfies AfterSignInAttempt;
  }
}

async function runAfterSignIn(module: ClientModule, isActive: () => boolean) {
  let lastError: unknown;

  for (const delayMs of AFTER_SIGN_IN_RETRY_DELAYS_MS) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- retries: each attempt starts only after the previous one failed
    const attempt = await attemptAfterSignIn(module, delayMs, isActive);

    if (attempt === "done" || attempt === "inactive") return;
    lastError = attempt.error;
  }

  if (isActive()) {
    console.error(
      `The ${module.name} module could not finish signing in`,
      lastError
    );
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();

  const state = useQuery({
    queryKey: ["auth-state"],
    // The app's first request. When no one was signed in yet (the first
    // check, or after signing in), it also carries what the modules show
    // first at this URL; later checks only re-read the session. The cache is
    // ready for the account before the response reaches the app.
    queryFn: async ({ signal }) => {
      const previous = queryClient.getQueryData<Bootstrap>(["auth-state"]);

      const query = previous?.authenticated
        ? {}
        : { path: window.location.pathname, search: window.location.search };

      const next = await responseJson(
        await api.api.bootstrap.$get({ query }, { init: { signal } })
      );

      prepareAccountQueries(queryClient, previous, next);

      return next;
    },
    // Just signed in where sessions must be bound to the device: asks again
    // until the browser has bound it (or the server says it won't be).
    refetchInterval: (query) =>
      query.state.data?.deviceBinding === "pending" ? 1000 : false,
  });

  const resolvedAccountId = state.data
    ? bootstrapAccountId(state.data)
    : undefined;

  // Once the account is known (and its old queries are cleared), modules,
  // and core for a settings or admin screen, start the requests for the
  // screen in the URL while its code loads.
  useEffect(() => {
    if (!resolvedAccountId) return;
    prefetchModules(queryClient, window.location.pathname);
    void prefetchScreen(queryClient, window.location.pathname);
  }, [queryClient, resolvedAccountId]);

  useEffect(() => {
    if (!resolvedAccountId) return;
    let active = true;
    let syncing = false;

    const sync = () => {
      if (syncing) return;
      syncing = true;
      void Promise.all(
        signInParts()
          .filter((module) => module.afterSignIn)
          .map((module) => runAfterSignIn(module, () => active))
      ).finally(() => {
        syncing = false;
      });
    };

    sync();

    const unsubscribe = onlineManager.subscribe((online) => {
      if (online) sync();
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [resolvedAccountId]);

  async function reloadAfterSessionChange() {
    // The server confirmed the change. The cached identity is already obsolete.
    clearAccountQueries(queryClient);
    await queryClient.resetQueries({ queryKey: ["auth-state"], exact: true });
  }

  async function bootstrap(
    input: { name: string; email: string },
    mock = false
  ) {
    if (mock) {
      await responseJson(
        await api.api.auth.mock.bootstrap.$post({ json: input })
      );
    } else {
      const options = await responseJson(
        await api.api.auth.bootstrap.options.$post({ json: input })
      );

      const response = await registerPasskey(options.options);

      await responseJson(
        await api.api.auth.bootstrap.verify.$post({
          json: { challengeId: options.challengeId, response },
        })
      );
    }

    await reloadAfterSessionChange();
  }

  async function login(mock = false) {
    if (mock) {
      await responseJson(
        await api.api.auth.mock.login.$post({
          json: { userId: "usr_demo_admin" },
        })
      );
    } else {
      const options = await responseJson(
        await api.api.auth.login.options.$post({ query: {} })
      );

      const response = await authenticateWithPasskey(options.options);

      await responseJson(
        await api.api.auth.login.verify.$post({
          json: { challengeId: options.challengeId, response },
        })
      );
    }

    await reloadAfterSessionChange();
  }

  async function reauthenticate(
    request: ReauthenticationRequest,
    mock = false
  ) {
    let result: { redirectTo: string | null };

    if (mock) {
      result = await responseJson(
        await api.api.auth.mock.login.$post({
          json:
            request.kind === "oidc"
              ? { userId: "usr_demo_admin", oidcRequestId: request.requestId }
              : {
                  userId: "usr_demo_admin",
                  samlRequestId: request.requestId,
                },
        })
      );
    } else {
      const options = await responseJson(
        await api.api.auth.login.options.$post({
          query:
            request.kind === "oidc"
              ? { oidcRequestId: request.requestId }
              : { samlRequestId: request.requestId },
        })
      );

      const response = await authenticateWithPasskey(options.options);

      result = await responseJson(
        await api.api.auth.login.verify.$post({
          json: { challengeId: options.challengeId, response },
        })
      );
    }

    if (!result.redirectTo) {
      throw new Error(
        `${request.kind.toUpperCase()} re-authentication did not return a continuation`
      );
    }

    // The app's sign-in continues with this session: once the browser has bound it.
    if (!(await deviceBindingSettled())) {
      throw new Error(DEVICE_BINDING_REQUIRED);
    }

    return result.redirectTo;
  }

  async function logout() {
    await beforeSignOut();
    await responseJson(await api.api.auth.logout.$post());
    await reloadAfterSessionChange();
  }

  async function completeAccessLink(kind: AccessLinkKind, token: string) {
    const options = await responseJson(
      kind === "invitation"
        ? await api.api.auth.invitation[":token"].options.$post({
            param: { token },
          })
        : await api.api.auth.recovery[":token"].options.$post({
            param: { token },
          })
    );

    const response = await registerPasskey(options.options);

    await responseJson(
      kind === "invitation"
        ? await api.api.auth.invitation[":token"].verify.$post({
            param: { token },
            json: { challengeId: options.challengeId, response },
          })
        : await api.api.auth.recovery[":token"].verify.$post({
            param: { token },
            json: { challengeId: options.challengeId, response },
          })
    );
    await reloadAfterSessionChange();
  }

  const value: AuthContextValue = {
    needsBootstrap: state.data?.needsBootstrap ?? false,
    setupDomains: state.data?.setupDomains ?? [],
    authenticated: state.data?.authenticated ?? false,
    deviceBindingRequired: state.data?.deviceBinding === "required",
    sessionVersion: state.data?.sessionVersion ?? null,
    user: state.data?.user ?? null,
    mockAuthEnabled: state.data?.mockAuthEnabled ?? false,
    workspaceLogoUrl: state.data?.workspaceLogoUrl ?? null,
    workspaceName: state.data?.workspaceName ?? null,
    // A failed initial check is unknown authentication, not a signed-out session.
    // Keep cached identity on background errors; only a successful response can revoke it.
    loading: state.isPending || state.data?.deviceBinding === "pending",
    error: state.data ? null : state.error,
    retry: async () => {
      await state.refetch();
    },
    bootstrap,
    login,
    reauthenticate,
    logout,
    completeAccessLink,
  };

  // oxlint-disable-next-line react/jsx-no-constructed-context-values -- its callbacks aren't memoized; consumers re-render with the provider
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const value = useContext(AuthContext);

  if (!value) throw new Error("useAuth must be used inside AuthProvider");

  return value;
}
