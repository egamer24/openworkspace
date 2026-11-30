import type { QueryClient } from "@tanstack/react-query";

import {
  adminBackupsQuery,
  adminConnectedAppsQuery,
  adminStateQuery,
  adminWebhooksQuery,
  directorySections,
} from "./admin/admin-queries";
import type { Bootstrap } from "./auth/auth-context";
import { preloadable } from "./lib/preloadable";
import type { SectionScreen } from "./modules";
import { clientModules } from "./modules";
import {
  accountSessionsQuery,
  connectedAppsQuery,
  pushConfigQuery,
} from "./settings/settings-queries";

/**
 * Core's lazily loaded screens under /settings and /admin, and what each
 * opens with, so a link can start loading them on intent and a page load at
 * their URL with the session check (see `prefetchScreen`).
 */

export const adminScreen = preloadable(() =>
  import("./admin/admin-page").then((module) => module.AdminPage)
);

export const coreSettingsScreens = {
  profile: preloadable(() =>
    import("./settings/profile-page").then((module) => module.ProfileSettings)
  ),
  appearance: preloadable(() =>
    import("./settings/appearance-page").then(
      (module) => module.AppearanceSettings
    )
  ),
  notifications: {
    ...preloadable(() =>
      import("./settings/notifications-page").then(
        (module) => module.NotificationsSettings
      )
    ),
    prefetch: (queryClient) => void queryClient.prefetchQuery(pushConfigQuery),
  },
  sessions: {
    ...preloadable(() =>
      import("./settings/sessions-page").then(
        (module) => module.SessionsSettings
      )
    ),
    prefetch: (queryClient) =>
      void queryClient.prefetchQuery(accountSessionsQuery),
  },
  mcp: preloadable(() =>
    import("./settings/mcp-page").then((module) => module.McpSettings)
  ),
  "connected-apps": {
    ...preloadable(() =>
      import("./settings/connected-apps-page").then(
        (module) => module.ConnectedAppsSettings
      )
    ),
    prefetch: (queryClient) =>
      void queryClient.prefetchQuery(connectedAppsQuery),
  },
} satisfies Record<string, SectionScreen>;

/**
 * What a core admin section opens with besides the overview (People, Teams
 * and Single sign-on apps read only that); its code is the admin screen's.
 */
function prefetchCoreAdminSection(queryClient: QueryClient, id: string) {
  if (id === "webhooks") void queryClient.prefetchQuery(adminWebhooksQuery);

  if (id === "connected-apps") {
    void queryClient.prefetchQuery(adminConnectedAppsQuery);
  }

  if (id === "backups") void queryClient.prefetchQuery(adminBackupsQuery);
}

function settingsScreen(id: string) {
  const screen: SectionScreen | undefined =
    Object.entries(coreSettingsScreens).find(([key]) => key === id)?.[1] ??
    clientModules()
      .flatMap((module) => module.settings ?? [])
      .find((section) => section.id === id);

  return screen;
}

function moduleAdminScreen(id: string) {
  const screen: SectionScreen | undefined = clientModules()
    .flatMap((module) => module.admin ?? [])
    .find((section) => section.id === id);

  return screen;
}

/** The screen at a /settings or /admin path and what it opens with; undefined elsewhere. */
function screenAt(pathname: string) {
  const [, area, section] = pathname.split("/");

  if (area === "settings") {
    const screen = settingsScreen(section || "profile");

    return {
      preload: () => screen?.preload?.(),
      prefetch: screen?.prefetch,
    };
  }

  if (area === "admin") {
    const moduleScreen = section ? moduleAdminScreen(section) : undefined;

    return {
      preload: () =>
        Promise.all([adminScreen.preload(), moduleScreen?.preload?.()]),
      prefetch: (queryClient: QueryClient) => {
        // At /admin, delegates with directory access open one of those sections first.
        const user = queryClient.getQueryData<Bootstrap>(["auth-state"])?.user;

        const needsDirectory = section
          ? Object.hasOwn(directorySections, section)
          : user &&
            user.role !== "admin" &&
            Object.values(directorySections).some((permission) =>
              user.permissions.includes(permission)
            );

        if (needsDirectory) {
          void queryClient.prefetchQuery(adminStateQuery);
        }

        if (section) prefetchCoreAdminSection(queryClient, section);
        moduleScreen?.prefetch?.(queryClient);
      },
    };
  }

  return undefined;
}

/** Loads the code of the screen at `pathname`; settles, failed or not. */
export async function preloadScreen(pathname: string) {
  try {
    await screenAt(pathname)?.preload();
  } catch (error) {
    // The screen's own lazy import retries and reports it.
    console.error(`Could not preload ${pathname}`, error);
  }
}

/**
 * Starts loading the screen at a /settings or /admin `pathname`: its code
 * and the API requests it opens with. For links, with `usePrefetchOnIntent`.
 */
export function prefetchScreen(queryClient: QueryClient, pathname: string) {
  const screen = screenAt(pathname);

  if (!screen) return Promise.resolve();
  screen.prefetch?.(queryClient);

  return preloadScreen(pathname);
}
