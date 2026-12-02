import type {
  AppEnv,
  QueueConsumer,
  WorkspaceModule,
} from "@open-workspace/core/module";
import { Hono } from "hono";

import { EMAIL_MODULE, emailQueueRoles, JMAP_PATH } from "../shared/module";
import type { EmailQueueRole } from "../shared/module";
import { emailPermissions, mailOauthScopes } from "../shared/permissions";
import { EMAIL_WEBHOOK_SOURCE, emailWebhookEvents } from "../shared/webhooks";
import { blockedSenderAdminRoutes } from "./admin/blocked-sender-routes";
import { forgetBackupHashes, mailBackup } from "./backups/mail-backup";
import { jmapRoutes } from "./jmap/routes";
import { runArchiveTick } from "./mail/archive";
import { mailArchiveRoutes } from "./mail/archive-routes";
import { mailBootstrap } from "./mail/bootstrap";
import { consumeDeliveryEvents } from "./mail/delivery-events";
import { demoRoutes } from "./mail/demo-routes";
import { mailDownloadRoutes } from "./mail/downloads";
import {
  addForwardDestinations,
  forwardDestinationRoutes,
} from "./mail/forward-destinations";
import { mailImportRoutes } from "./mail/import-routes";
import { deleteMailboxStorage } from "./mail/mailbox-deletion";
import { emailMcpEvents } from "./mail/mcp-events";
import { consumeOfficePreviews } from "./mail/office-preview-queue";
import { erasePersonMail } from "./mail/person-erasure";
import {
  consumePushNotifications,
  deleteUserJmapPushSubscriptions,
  notificationPreferenceRoutes,
} from "./mail/push-notifications";
import { receiveEmail } from "./mail/receive";
import { mailRemoteRoutes } from "./mail/remote-routes";
import { mailRoutes } from "./mail/routes";
import { emailWebhookData } from "./mail/webhook-source";
import { seedEmailDemo } from "./mailbox/demo-seed";

/** Routes the browser and MCP use under /api. */
export const mailAccountApi = new Hono<AppEnv>()
  // Ahead of mailRoutes, whose session check it does without (it answers
  // first, so that middleware never runs for it).
  .route("/mail/remote", mailRemoteRoutes)
  .route("/mail/import", mailImportRoutes)
  .route("/mail/forward-destinations", forwardDestinationRoutes)
  .route("/mail/archive", mailArchiveRoutes)
  .route("/mail", mailRoutes)
  .route("/admin", blockedSenderAdminRoutes);

const mailPublicRoutes = new Hono<AppEnv>()
  .route("/", jmapRoutes)
  .route("/api/downloads", mailDownloadRoutes)
  .route("/api/demo", demoRoutes)
  .route("/api/notifications", notificationPreferenceRoutes);

/** The routes this module adds, for the browser's typed client. */
export const mailBrowserApi = new Hono<AppEnv>()
  .route("/api", mailAccountApi)
  .route("/", mailPublicRoutes);

export type MailAppType = typeof mailBrowserApi;

/**
 * Team mail: personal and shared inboxes, mailing lists, previews, safety,
 * and push. `Email()` in alchemy.run.ts puts it in the generated Worker
 * entry, which also exports `MailboxDO` and `OfficePreviewContainer`.
 */
export function email() {
  return {
    name: EMAIL_MODULE,
    accountApi: mailAccountApi,
    bootstrap: mailBootstrap,
    permissions: emailPermissions,
    oauthScopes: mailOauthScopes,
    routes: mailPublicRoutes,
    // Mail apps get tokens for JMAP alone (jmap/routes.ts checks them).
    protectedResources: [
      { path: JMAP_PATH, name: "OpenWorkspace mail (JMAP)" },
    ],
    email: (message, env) => receiveEmail(message, env),
    queues: {
      [emailQueueRoles.officePreviews]: (batch, env) =>
        consumeOfficePreviews(batch, env),
      [emailQueueRoles.pushNotifications]: (batch, env) =>
        consumePushNotifications(batch, env),
      [emailQueueRoles.deliveryEvents]: (batch, env) =>
        consumeDeliveryEvents(batch, env),
    } satisfies Record<EmailQueueRole, QueueConsumer>,
    // Hourly: the mail archive's retries (a no-op without its bucket).
    scheduled: (controller, env) =>
      runArchiveTick(env, new Date(controller.scheduledTime)),
    mcpTools: () =>
      import("./mcp/tools").then((tools) => tools.registerMailTools),
    webhookEvents: emailWebhookEvents,
    mcpEvents: emailMcpEvents,
    webhookSources: { [EMAIL_WEBHOOK_SOURCE]: emailWebhookData },
    backup: mailBackup,
    hooks: {
      mailboxSaved: async (env, mailboxId) => {
        await Promise.all([
          addForwardDestinations(env, mailboxId),
          forgetBackupHashes(env, mailboxId),
        ]);
      },
      mailboxDeleted: deleteMailboxStorage,
      personErased: erasePersonMail,
      sessionsRevoked: deleteUserJmapPushSubscriptions,
      seedDemo: (env) => seedEmailDemo(env),
    },
  } satisfies WorkspaceModule;
}
