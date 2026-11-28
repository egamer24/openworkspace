import { queryOptions } from "@tanstack/react-query";

import { api, responseJson } from "../lib/api";

/**
 * The queries administration's sections open with, shared by the screens
 * and by the prefetch that starts them before a section opens (see
 * screens.ts). Kept free of UI imports so the app's entry stays small.
 */

/** Sections backed by the directory, in their order in delegated administration. */
export const directorySections = {
  people: "manage_people",
  teams: "manage_teams",
  "sso-applications": "manage_apps",
} as const;

export const adminStateQuery = queryOptions({
  queryKey: ["admin-state"],
  queryFn: async () => responseJson(await api.api.admin.state.$get()),
});

export const adminWebhooksQuery = queryOptions({
  queryKey: ["admin-webhooks"],
  queryFn: async () => responseJson(await api.api.admin.webhooks.$get()),
});

export const adminConnectedAppsQuery = queryOptions({
  queryKey: ["admin-mcp-clients"],
  queryFn: async () => responseJson(await api.api.admin["mcp-clients"].$get()),
});

export const adminBackupsQuery = queryOptions({
  queryKey: ["admin-backups"],
  queryFn: async () => responseJson(await api.api.admin.backups.$get()),
});

export const updateIntervalMs = 6 * 60 * 60 * 1000;

export const adminUpdatesQuery = queryOptions({
  queryKey: ["admin-updates"],
  queryFn: async () => responseJson(await api.api.admin.updates.$get()),
  staleTime: updateIntervalMs,
  retry: false,
});
