// Core's styles first, so modules' stylesheets follow them.
import "./styles.css";
import {
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { throttle } from "nuqs";
import { NuqsAdapter } from "nuqs/adapters/react-router/v8";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter } from "react-router";
import { RouterProvider } from "react-router/dom";

import { required } from "../shared/invariant";
import { App } from "./app";
import { AuthProvider } from "./auth/auth-context";
import {
  RootErrorBoundary,
  RootRouteError,
} from "./components/root-error-boundary";
import { Toaster } from "./components/ui/sonner";
import { ApiError } from "./lib/api";
import { preloadModules } from "./modules";
import { registerServiceWorker } from "./pwa/register-service-worker";
import { reloadOnStaleCode } from "./pwa/stale-code";
import { preloadScreen } from "./screens";

reloadOnStaleCode();

registerServiceWorker();

// Most visits are signed in: fetch the modules' first screens, and the
// settings or admin screen in the URL, alongside the session check instead
// of after it.
void preloadModules();

void preloadScreen(window.location.pathname);

// A request refused as signed out checks the session again, which shows
// sign-in if it ended.
function recheckSessionOn401(error: Error) {
  if (error instanceof ApiError && error.status === 401) {
    void queryClient.invalidateQueries({ queryKey: ["auth-state"] });
  }
}

const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: recheckSessionOn401 }),
  mutationCache: new MutationCache({ onError: recheckSessionOn401 }),
  defaultOptions: { queries: { staleTime: 15_000, retry: 1 } },
});

// Keep route matching in App. The data router lets an editor block a transition
// before its route unmounts, including a browser Back or Forward navigation.
const router = createBrowserRouter([
  {
    path: "*",
    ErrorBoundary: RootRouteError,
    element: (
      <NuqsAdapter
        defaultOptions={{ shallow: false, limitUrlUpdates: throttle(0) }}
      >
        <AuthProvider>
          <App />
          <Toaster position="bottom-right" />
        </AuthProvider>
      </NuqsAdapter>
    ),
  },
]);

createRoot(
  required(document.querySelector("#root"), "index.html has no #root element")
).render(
  <StrictMode>
    <RootErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </RootErrorBoundary>
  </StrictMode>
);
