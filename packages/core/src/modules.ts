import type { QueryClient } from "@tanstack/react-query";
import type { JSONValue } from "hono/utils/types";
import type { LucideIcon } from "lucide-react";
import type { ComponentType } from "react";
import modules from "virtual:open-workspace/modules";

import type { WebhookEventDeclaration } from "../shared/webhooks";
import type { MailboxDelivery, WorkspacePermission } from "../shared/workspace";
import type { AdminTeam, AdminUser } from "./admin/types";

/**
 * Slots a module offers the others' client parts, e.g. mail's actions on an
 * attachment. Core declares none: the module that offers a slot adds it by
 * declaration merging, named `<module>.<slot>`, with the type of an entry,
 *
 *     declare module "@open-workspace/core/ui" {
 *       interface ClientExtensions {
 *         "email.messageActions": MessageAction;
 *       }
 *     }
 *
 * and reads the entries with `moduleExtensions`.
 */
// oxlint-disable-next-line typescript/consistent-type-definitions, typescript/no-empty-interface, typescript/no-empty-object-type -- modules add the slots by declaration merging
export interface ClientExtensions {}

/**
 * A module's part of the browser app. A module's client entry default-exports
 * one; `OpenWorkspace` builds the app from core's UI and the entries of the
 * listed modules at deploy time. Keep the entry light: lazy-load screens.
 * Styles the module needs are imported from its entry.
 */
export type ClientModule = {
  name: string;
  /** What a signed-in person sees at "/"; the first module's wins. */
  home?: {
    /** Named in "Back to …" links, e.g. "mail". */
    label: string;
    Component: ComponentType;
  };
  /** The module's app in the app switcher, e.g. Mail at "/". */
  app?: { label: string; Icon: LucideIcon; path: string };
  /** More routes for signed-in people, e.g. "/mail/:mailboxId/:folder?/:conversationId?". */
  routes?: { path: string; Component: ComponentType }[];
  /** Settings sections, at /settings/<id>. */
  settings?: ({
    /** The section's URL segment: unique among core's and every module's sections. */
    id: string;
    label: string;
    description: string;
    Icon: LucideIcon;
  } & SectionScreen)[];
  /** Administration sections, at /admin/<id>. */
  admin?: ({
    /** The section's URL segment: unique among core's and every module's sections. */
    id: string;
    label: string;
    Icon: LucideIcon;
    /**
     * Who may open the section; administrators always can. Without one, only
     * administrators: guard its routes with `requireAdmin`.
     */
    permission?: WorkspacePermission;
    title: string;
    description: string;
  } & SectionScreen)[];
  /**
   * Sections in the editor of a team's saved address, under Administration →
   * Teams, e.g. a shared inbox's signature. Only people who can manage teams
   * see them. A section registers with `useAddressSection({ dirty, save })`,
   * and the editor's "Save address" saves it after the address; `save` uses
   * the module's own routes, guarded with `requirePermission("manage_teams")`.
   */
  teamAddress?: {
    /** Unique among every module's team address sections. */
    id: string;
    Component: ComponentType<{ address: TeamAddress }>;
  }[];
  /**
   * Sections in the editor of a person's saved address, under
   * Administration → People, e.g. a forward's destinations. The counterpart
   * of `teamAddress`: a section registers with `useAddressSection` and saves
   * with "Save address", through routes guarded with
   * `requirePermission("manage_people")`.
   */
  userAddress?: {
    /** Unique among every module's person address sections. */
    id: string;
    Component: ComponentType<{ address: UserAddress }>;
  }[];
  /**
   * Sections in a person's card under Administration → People, below its
   * own fields, e.g. what the module keeps for them. Only people who can
   * manage people see them. A section saves on its own, with its own
   * buttons and routes guarded with `requirePermission("manage_people")`.
   */
  person?: {
    /** Unique among every module's person sections. */
    id: string;
    Component: ComponentType<{ user: AdminUser }>;
  }[];
  /**
   * Sections in a saved team's card under Administration → Teams, below its
   * addresses. Like `person`, they save on their own, through routes
   * guarded with `requirePermission("manage_teams")`.
   */
  team?: {
    /** Unique among every module's team sections. */
    id: string;
    Component: ComponentType<{ team: AdminTeam }>;
  }[];
  /**
   * One sentence on what the module deletes with a person (its
   * `personErased` hook), e.g. "Their notes are deleted.", added to what
   * "Delete person" tells the administrator.
   */
  personErasure?: string;
  /**
   * Blocks on Settings → Notifications, below this device's switch: what
   * the module notifies the person about, e.g. mail's mailboxes.
   */
  notifications?: {
    /** Unique among every module's notification blocks. */
    id: string;
    Component: ComponentType;
  }[];
  /**
   * Entries for slots other modules offer (see `ClientExtensions`), e.g.
   * `{ "email.messageActions": [createNote] }`. Without the module that
   * offers the slot, they are never shown.
   */
  extensions?: { [Slot in keyof ClientExtensions]?: ClientExtensions[Slot][] };
  /**
   * Where things shared to the installed app from another app (the
   * system's share sheet) can go, e.g. a new message. The person picks one
   * on /share, or goes straight to the only one that accepts what was
   * shared (see `ShareTarget`).
   */
  shareTargets?: ShareTarget[];
  /**
   * Webhook events the module sends, offered in the webhook editor before
   * core's: the same declaration as its `WorkspaceModule.webhookEvents`.
   */
  webhookEvents?: Record<string, WebhookEventDeclaration>;
  /** Mounted while someone is signed in, e.g. realtime connections. */
  background?: ComponentType;
  /**
   * Starts loading the code of what a signed-in person sees first, e.g. the
   * home screen's lazy chunk (see `preloadable`). Core calls it when the app
   * starts, in parallel with the session check, and shows signed-in screens
   * only once it settled, so no Suspense fallback flashes. No API calls.
   */
  preload?: () => Promise<void>;
  /**
   * Starts the API requests for what the signed-in app is about to show at
   * `pathname`, e.g. with `queryClient.prefetchQuery`, so they run
   * while screens load. Called once the account is known (again if it
   * changes); errors are the module's to ignore.
   */
  prefetch?: (context: { queryClient: QueryClient; pathname: string }) => void;
  /**
   * Puts the module's part of the app's startup data (what its
   * `WorkspaceModule.bootstrap` loaded on the server for the URL) into the
   * query cache, under the keys its screens read, so they do not ask again.
   * Called before signed-in screens render, once per account. `data` is the
   * JSON of what that `bootstrap` returned.
   */
  seed?: (context: { queryClient: QueryClient; data: JSONValue }) => void;
  /** Runs after sign-in (and on reconnect); retried on failure. */
  afterSignIn?: () => Promise<void>;
  /**
   * Runs before sign-out, while the session still works, e.g. to forget
   * what the module stored for this device. Sign-out goes ahead even if it
   * fails.
   */
  beforeSignOut?: () => Promise<void>;
};

/** What was shared to the installed app; any part may be missing. */
export type SharedContent = {
  title?: string;
  text?: string;
  url?: string;
  files: File[];
};

/** Somewhere shared content can go, offered on /share. */
export type ShareTarget = {
  /** Unique among every module's share targets. */
  id: string;
  label: string;
  Icon: LucideIcon;
  /**
   * What it takes. With files shared, it is offered when each matches one
   * of `files`' content types, e.g. "image/*" or "application/pdf" (a
   * lone "*" takes any); without, when it takes `text` (a title, text or a
   * URL).
   */
  accepts: { files?: string[]; text?: boolean };
  /**
   * Takes over: usually opens the module's screen with the content, with
   * `navigate`. If it resolves without leaving /share, the app opens home;
   * a rejection is shown, and the person can pick again.
   */
  open: (
    shared: SharedContent,
    app: { navigate: (to: string) => void }
  ) => void | Promise<void>;
};

/**
 * A settings or administration section's screen. Its link starts `preload`
 * and `prefetch` when the person points at, focuses or touches it, and a
 * page load at its URL starts them with the session check, so it usually
 * opens without a fallback or placeholder. `preloadable` gives `Component`
 * and `preload`.
 */
export type SectionScreen = {
  Component: ComponentType;
  /** Loads the screen's code. */
  preload?: () => Promise<ComponentType>;
  /** Starts the API requests the screen opens with, e.g. `queryClient.prefetchQuery`. */
  prefetch?: (queryClient: QueryClient) => void;
};

/** What an address section gets in either editor: the address as the form has it. */
type EditedAddress = {
  mailboxId: string;
  address: string;
  displayName: string;
  /**
   * How it delivers: its own mailbox, a mailing list (teams), an alias, or
   * a forward. The editor's current choice, which may not be saved yet.
   */
  delivery: MailboxDelivery;
  /** A forward's outside addresses as the form has them; empty otherwise. */
  forwardTo: string[];
};

/** A team's address, as a module's `teamAddress` section gets it. */
export type TeamAddress = EditedAddress & { teamId: string };

/** A person's address, as a module's `userAddress` section gets it. */
export type UserAddress = EditedAddress & {
  userId: string;
  /** Their primary address, which always keeps its own mailbox. */
  isPrimary: boolean;
};

/** URL segments of core's own sections under /settings and /admin. */
const coreSectionIds = {
  settings: [
    "profile",
    "appearance",
    "notifications",
    "sessions",
    "mcp",
    "connected-apps",
  ],
  admin: [
    "people",
    "teams",
    "sso-applications",
    "webhooks",
    "connected-apps",
    "branding",
    "backups",
  ],
} satisfies Record<"settings" | "admin", string[]>;

let checkedModules: readonly ClientModule[] | undefined;

/**
 * The modules without a section whose id core or an earlier module already
 * took: a settings or administration section's id is its URL, so a second
 * one would never open, or open as another, and the other sections' ids
 * are their keys. It is logged and left out rather than thrown: the list
 * is only known in the browser, where a throw would leave the whole app,
 * sign-in included, blank.
 */
function withUniqueSections(listed: readonly ClientModule[]) {
  const taken = {
    settings: new Set<string>(coreSectionIds.settings),
    admin: new Set<string>(coreSectionIds.admin),
    person: new Set<string>(),
    team: new Set<string>(),
    notifications: new Set<string>(),
    shareTargets: new Set<string>(),
  };

  const unique = <Section extends { id: string }>(
    area: keyof typeof taken,
    module: ClientModule,
    sections: Section[] | undefined
  ) =>
    sections?.filter(({ id }) => {
      if (!taken[area].has(id)) {
        taken[area].add(id);

        return true;
      }

      console.error(
        `Module ${module.name}'s ${area} section "${id}" is defined already; it is left out`
      );

      return false;
    });

  return listed.map((module) => ({
    ...module,
    settings: unique("settings", module, module.settings),
    admin: unique("admin", module, module.admin),
    person: unique("person", module, module.person),
    team: unique("team", module, module.team),
    notifications: unique("notifications", module, module.notifications),
    shareTargets: unique("shareTargets", module, module.shareTargets),
  }));
}

/** The modules built into this app, in the order they were listed. */
export function clientModules() {
  // Read lazily: module entries import core's UI, so this binding may not
  // be initialized while modules load.
  checkedModules ??= withUniqueSections(modules);

  return checkedModules;
}

let preloading: Promise<void> | undefined;
let preloaded = false;

/** Starts every module's `preload` once; settles when all did, failed or not. */
export function preloadModules() {
  preloading ??= Promise.all(
    clientModules().map(async (module) => {
      try {
        await module.preload?.();
      } catch (error) {
        // The screen's own lazy import retries and reports it.
        console.error(`Module ${module.name} could not preload`, error);
      }
    })
  ).then(() => {
    preloaded = true;
  });

  return preloading;
}

export function modulesPreloaded() {
  return preloaded;
}

/** Every module's entries for another module's slot, in the modules' order. */
export function moduleExtensions<Slot extends keyof ClientExtensions>(
  slot: Slot
) {
  return clientModules().flatMap((module) => module.extensions?.[slot] ?? []);
}

/** Lets every module start loading what `pathname` shows; failures are logged. */
export function prefetchModules(queryClient: QueryClient, pathname: string) {
  for (const module of clientModules()) {
    try {
      module.prefetch?.({
        queryClient,
        pathname,
      });
    } catch (error) {
      console.error(`Module ${module.name} could not prefetch`, error);
    }
  }
}

/** Gives every module its part of the startup data; failures are logged. */
export function seedModules(
  queryClient: QueryClient,
  slices: Readonly<Record<string, JSONValue>>
) {
  for (const module of clientModules()) {
    if (!module.seed || !(module.name in slices)) continue;

    try {
      module.seed({ queryClient, data: slices[module.name] });
    } catch (error) {
      console.error(
        `Module ${module.name} could not use its startup data`,
        error
      );
    }
  }
}

/**
 * Core's own part of signing in and out: this device's push subscription,
 * which every module's notifications share. It follows the session, so it
 * is claimed after sign-in and dropped before sign-out.
 */
const corePushDevice: ClientModule = {
  name: "core",
  afterSignIn: async () => {
    const { syncCurrentPushSubscription } =
      await import("./pwa/push-subscription");

    await syncCurrentPushSubscription();
  },
  beforeSignOut: async () => {
    const { removePushSubscriptionForSignOut } =
      await import("./pwa/push-subscription");

    await removePushSubscriptionForSignOut();
  },
};

/** What runs after sign-in and before sign-out: core's part, then each module's. */
export function signInParts() {
  return [corePushDevice, ...clientModules()];
}

/** Lets core and every module clean up before sign-out; failures do not stop it. */
export async function beforeSignOut() {
  await Promise.all(
    signInParts().map(async (module) => {
      try {
        await module.beforeSignOut?.();
      } catch (error) {
        console.error(
          `Module ${module.name} could not prepare for sign-out`,
          error
        );
      }
    })
  );
}

/** What "Back to …" links name the signed-in home. */
export function homeLabel() {
  return clientModules().find((module) => module.home)?.home?.label ?? "home";
}
