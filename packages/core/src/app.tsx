import { useQuery } from "@tanstack/react-query";
import { LoaderCircle } from "lucide-react";
import { Fragment, lazy, Suspense, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Navigate, Route, Routes, useNavigate } from "react-router";

import { SAML_LOGIN_PAGE } from "../shared/paths";
import { adminUpdatesQuery, updateIntervalMs } from "./admin/admin-queries";
import { AuthCheckError } from "./auth/auth-check-error";
import { useAuth } from "./auth/auth-context";
import { AuthScreen } from "./auth/auth-screen";
import { clientModules, modulesPreloaded, preloadModules } from "./modules";
import { followNotificationClicks } from "./pwa/register-service-worker";
import { adminScreen, coreSettingsScreens, preloadScreen } from "./screens";
import { SettingsShell } from "./settings/settings-shell";

const AccessLinkScreen = lazy(() =>
  import("./auth/access-link-screen").then((module) => ({
    default: module.AccessLinkScreen,
  }))
);

const HomePage = lazy(() =>
  import("./home-page").then((module) => ({ default: module.HomePage }))
);

const OidcConsentScreen = lazy(() =>
  import("./auth/oidc-consent-screen").then((module) => ({
    default: module.OidcConsentScreen,
  }))
);

const OidcLoginScreen = lazy(() =>
  import("./auth/oidc-login-screen").then((module) => ({
    default: module.OidcLoginScreen,
  }))
);

const OidcLogoutScreen = lazy(() =>
  import("./auth/oidc-logout-screen").then((module) => ({
    default: module.OidcLogoutScreen,
  }))
);

const SamlLoginScreen = lazy(() =>
  import("./auth/saml-login-screen").then((module) => ({
    default: module.SamlLoginScreen,
  }))
);

const ShareScreen = lazy(() =>
  import("./share/share-screen").then((module) => ({
    default: module.ShareScreen,
  }))
);

const SettingsConnectedAppsPage =
  coreSettingsScreens["connected-apps"].Component;

/** Shown while the session or a screen's code loads; it fades in late so quick loads don't flash. */
function LoadingScreen() {
  return (
    <main
      className="bg-background relative grid min-h-dvh place-items-center"
      role="status"
      aria-label="Loading"
    >
      <div
        aria-hidden="true"
        className="bg-dot-grid absolute inset-0 [animation:fade-in_0.25s_ease-out_0.3s_both] opacity-0"
      />
      <span className="relative [animation:fade-in_0.25s_ease-out_0.3s_both] opacity-0">
        <LoaderCircle className="text-muted-foreground animate-spin" />
      </span>
    </main>
  );
}

export function App() {
  const auth = useAuth();
  useQuery({
    ...adminUpdatesQuery,
    enabled: auth.user?.role === "admin",
    refetchInterval: updateIntervalMs,
  });
  const navigate = useNavigate();
  const [modulesReady, setModulesReady] = useState(modulesPreloaded);
  useEffect(
    () => followNotificationClicks((href) => void navigate(href)),
    [navigate]
  );
  useEffect(() => {
    if (modulesReady) return;

    void Promise.all([
      preloadModules(),
      preloadScreen(window.location.pathname),
    ]).then(() => setModulesReady(true));
  }, [modulesReady]);

  // Signed-in screens wait for the modules' preloaded code and the code of
  // the screen in the URL (both started with the session check in main.tsx)
  // so they render without a Suspense fallback.
  if (auth.loading || (auth.authenticated && !modulesReady)) {
    return <LoadingScreen />;
  }

  if (auth.error) return <AuthCheckError onRetry={auth.retry} />;
  const modules = clientModules();

  const Home =
    modules.find((module) => module.home)?.home?.Component ?? HomePage;

  const signedIn = (element: ReactNode) =>
    auth.authenticated ? element : <AuthScreen />;

  const settings = auth.authenticated ? (
    <SettingsShell />
  ) : (
    <Navigate to="/" replace />
  );

  // A different account (or none) starts the app afresh, with no screen state
  // left from the previous one.
  return (
    <Fragment key={auth.user?.id ?? "signed-out"}>
      {auth.authenticated
        ? modules.map(({ name, background: Background }) =>
            Background ? (
              <Suspense key={name} fallback={null}>
                <Background />
              </Suspense>
            ) : null
          )
        : null}
      <Suspense fallback={<LoadingScreen />}>
        <Routes>
          <Route
            path="/invite/:token"
            element={
              auth.authenticated ? (
                <Navigate to="/" replace />
              ) : (
                <AccessLinkScreen kind="invitation" />
              )
            }
          />
          <Route
            path="/recover/:token"
            element={
              auth.authenticated ? (
                <Navigate to="/" replace />
              ) : (
                <AccessLinkScreen kind="recovery" />
              )
            }
          />
          <Route path="/oidc/login/:requestId" element={<OidcLoginScreen />} />
          <Route
            path="/oidc/consent/:requestId"
            element={
              auth.authenticated ? <OidcConsentScreen /> : <AuthScreen />
            }
          />
          <Route
            path="/oidc/logout"
            element={
              auth.authenticated ? (
                <OidcLogoutScreen />
              ) : (
                <Navigate to="/" replace />
              )
            }
          />
          <Route
            path={`${SAML_LOGIN_PAGE}/:requestId`}
            element={<SamlLoginScreen />}
          />
          <Route
            path="/admin/:section?/:id?"
            element={
              auth.authenticated && auth.user?.permissions.length ? (
                <adminScreen.Component />
              ) : (
                <Navigate to="/" replace />
              )
            }
          />
          <Route path="/settings" element={settings}>
            <Route
              index
              element={<Navigate to="/settings/profile" replace />}
            />
            <Route
              path="profile"
              element={<coreSettingsScreens.profile.Component />}
            />
            <Route
              path="appearance"
              element={<coreSettingsScreens.appearance.Component />}
            />
            <Route
              path="notifications"
              element={<coreSettingsScreens.notifications.Component />}
            />
            {modules
              .flatMap((module) => module.settings ?? [])
              .map(({ id, Component }) => (
                <Route key={id} path={id} element={<Component />} />
              ))}
            <Route
              path="sessions"
              element={<coreSettingsScreens.sessions.Component />}
            />
            <Route path="mcp" element={<coreSettingsScreens.mcp.Component />} />
            <Route
              path="connected-apps"
              element={<SettingsConnectedAppsPage />}
            />
          </Route>
          <Route path="/share" element={signedIn(<ShareScreen />)} />
          <Route path="/" element={signedIn(<Home />)} />
          {modules
            .flatMap((module) => module.routes ?? [])
            .map(({ path, Component }) => (
              <Route key={path} path={path} element={signedIn(<Component />)} />
            ))}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </Fragment>
  );
}
