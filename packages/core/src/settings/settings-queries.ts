import { queryOptions } from "@tanstack/react-query";

import { api, responseJson } from "../lib/api";
import { sessionQueryKeys } from "../lib/session-query-keys";

/**
 * The queries settings sections open with, shared by the screens and by
 * the prefetch that starts them before a section opens (see screens.ts).
 * Kept free of UI imports so the app's entry stays small.
 */

export const accountSessionsQuery = queryOptions({
  queryKey: sessionQueryKeys.account,
  queryFn: async () => responseJson(await api.api.auth.sessions.$get()),
});

export const pushConfigQuery = queryOptions({
  queryKey: ["push-config"],
  queryFn: async () => responseJson(await api.api.push.config.$get()),
  staleTime: 60_000,
});

export const connectedAppsQuery = queryOptions({
  queryKey: ["connected-apps"],
  queryFn: async () =>
    responseJson(await api.api.auth["connected-apps"].$get()),
});
