import type {
  AppEnv,
  QueueConsumer,
  WorkspaceModule,
} from "@open-workspace/core/module";
import { Hono } from "hono";

import { EMAIL_MODULE, emailQueueRoles, JMAP_PATH } from "../shared/module";
import type { EmailQueueRole } from "../shared/module";
import {
  emailPermissions,
  emailTeamPermissions,
  mailOauthScopes,
} from "../shared/permissions";
import { EMAIL_WEBHOOK_SOURCE, emailWebhookEvents } from "../shared/webhooks";
import { addressEventHandlers, addressHooks } from "./admin/address-hooks";
import { blockedSenderAdminRoutes } from "./admin/blocked-sender-routes";
import { mailboxAdminRoutes } from "./admin/mailbox-routes";
import { addressBackup } from "./backups/address-backup";
import { mailBackup } from "./backups/mail-backup";
import { jmapRoutes } from "./jmap/routes";
import { runArchiveTick } from "./mail/archive";
import { mailArchiveRoutes } from "./mail/archive-routes";
import { mailBootstrap } from "./mail/bootstrap";
import { consumeDeliveryEvents } from "./mail/delivery-events";
import { demoRoutes } from "./mail/demo-routes";
import { mailDownloadRoutes } from "./mail/downloads";
import { forwardDestinationRoutes } from "./mail/forward-destinations";
import { mailImportRoutes } from "./mail/import-routes";
import { mailboxResource } from "./mail/mailbox-resource";
import { emailMcpEvents } from "./mail/mcp-events";
import { mtaStsRoutes } from "./mail/mta-sts";
import { consumeOfficePreviews } from "./mail/office-preview-queue";
import {
  consumePushNotifications,
  deleteUserJmapPushSubscriptions,
  notificationPreferenceRoutes,
} from "./mail/push-notifications";
import { receiveEmail } from "./mail/receive";
import { mailRemoteRoutes } from "./mail/remote-routes";
import { mailRoutes } from "./mail/routes";
import { reportUnlistedMailboxDomains } from "./mail/unlisted-domains";
import { emailWebhookData } from "./mail/webhook-source";
import { seedEmailDemo } from "./mailbox/demo-seed";
import { deliveryReportRoutes, pruneDeliveryReports } from "./reports/routes";

/** Routes the browser and MCP use under /api. */
export const mailAccountApi = new Hono<AppEnv>()
  // Ahead of mailRoutes, whose session check it does without (it answers
  // first, so that middleware never runs for it).
  .route("/mail/remote", mailRemoteRoutes)
  .route("/mail/import", mailImportRoutes)
  .route("/mail/forward-destinations", forwardDestinationRoutes)
  .route("/mail/archive", mailArchiveRoutes)
  .route("/mail/reports", deliveryReportRoutes)
  .route("/mail", mailRoutes)
  .route("/admin", blockedSenderAdminRoutes)
  .route("/admin", mailboxAdminRoutes);

const mailPublicRoutes = new Hono<AppEnv>()
  .route("/", jmapRoutes)
  .route("/", mtaStsRoutes)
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
    teamPermissions: emailTeamPermissions,
    oauthScopes: mailOauthScopes,
    routes: mailPublicRoutes,
    // Mail apps get tokens for JMAP alone (jmap/routes.ts checks them).
    protectedResources: [
      { path: JMAP_PATH, name: "OpenWorkspace mail (JMAP)" },
    ],
    email: (message, env, ctx) => {
      ctx.waitUntil(reportUnlistedMailboxDomains(env.DB));

      return receiveEmail(message, env);
    },
    queues: {
      [emailQueueRoles.officePreviews]: (batch, env) =>
        consumeOfficePreviews(batch, env),
      [emailQueueRoles.pushNotifications]: (batch, env) =>
        consumePushNotifications(batch, env),
      [emailQueueRoles.deliveryEvents]: (batch, env) =>
        consumeDeliveryEvents(batch, env),
    } satisfies Record<EmailQueueRole, QueueConsumer>,
    // Hourly: the mail archive's retries (a no-op without its bucket), and old delivery reports.
    // Each runs whether or not another failed.
    scheduled: async (controller, env) => {
      const now = new Date(controller.scheduledTime);

      const failed = (
        await Promise.allSettled([
          reportUnlistedMailboxDomains(env.DB),
          runArchiveTick(env, now),
          pruneDeliveryReports(env.DB, now),
        ])
      ).flatMap((result) =>
        result.status === "rejected" ? [result.reason] : []
      );

      if (failed.length) {
        throw new AggregateError(
          failed,
          "The mail module's hourly upkeep failed"
        );
      }
    },
    mcpTools: () =>
      import("./mcp/tools").then((tools) => tools.registerMailTools),
    resources: { mailbox: mailboxResource },
    webhookEvents: emailWebhookEvents,
    mcpEvents: emailMcpEvents,
    webhookSources: { [EMAIL_WEBHOOK_SOURCE]: emailWebhookData },
    backup: { ...mailBackup, workspace: addressBackup },
    on: addressEventHandlers,
    hooks: {
      ...addressHooks,
      sessionsRevoked: deleteUserJmapPushSubscriptions,
      seedDemo: (env) => seedEmailDemo(env),
    },
  } satisfies WorkspaceModule;
}
