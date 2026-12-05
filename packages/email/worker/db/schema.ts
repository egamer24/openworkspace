import { oidcGrants, teams, users } from "@open-workspace/core/schema";
import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  sqliteView,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";

import { listPostingPolicies, mailboxDeliveries } from "../../shared/addresses";
import type { RichImage } from "../../shared/rich-content";

/** D1 tables of the mail module; core's tables are in @open-workspace/core. */

/**
 * Addresses: a person's (their primary one is the address they sign in
 * with) or a team's, each with how it delivers.
 */
export const mailboxes = sqliteTable(
  "mailboxes",
  {
    id: text("id").primaryKey(),
    localPart: text("local_part").notNull(),
    /** One of `domains` in alchemy.run.ts, lowercase; checked in code, not by a foreign key. */
    domain: text("domain").notNull(),
    displayName: text("display_name").notNull(),
    ownerUserId: text("owner_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    /** The team whose members share this mailbox; null for personal mailboxes. */
    teamId: text("team_id").references(() => teams.id, {
      onDelete: "restrict",
    }),
    /**
     * An address with its own mailbox (inbox); for a team, a mailing list
     * that copies each message into every member's own mailbox (list); an
     * alias that delivers into `aliasOf`; or a forward to `forwardTo`.
     * Only an inbox can be primary or a catch-all (admin/mailbox-routes.ts).
     */
    delivery: text("delivery", { enum: mailboxDeliveries })
      .notNull()
      .default("inbox"),
    /**
     * The inbox or list an alias delivers into, of the same owner or team.
     * Deleting a mailbox deletes its aliases first, each as an address of its
     * own, so nothing relies on a cascade (restrict catches a missed one).
     */
    aliasOf: text("alias_of").references(
      () => {
        // Typed, so the table's type doesn't depend on itself.
        const target: AnySQLiteColumn = mailboxes.id;

        return target;
      },
      { onDelete: "restrict" }
    ),
    /** A forward's outside addresses, each an Email Routing destination. */
    forwardTo: text("forward_to", { mode: "json" }).$type<string[]>(),
    /** Gets mail for addresses on its domain that nothing else takes. */
    catchAll: integer("catch_all", { mode: "boolean" })
      .notNull()
      .default(false),
    /** Who may write to a mailing list; unused for inboxes. */
    listPosting: text("list_posting", { enum: listPostingPolicies })
      .notNull()
      .default("workspace"),
    isPrimary: integer("is_primary", { mode: "boolean" })
      .notNull()
      .default(false),
    createdByUserId: text("created_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    uniqueIndex("mailboxes_address_unique").on(table.domain, table.localPart),
    uniqueIndex("mailboxes_owner_primary_unique")
      .on(table.ownerUserId)
      .where(sql`${table.isPrimary} = 1`),
    index("mailboxes_owner_idx").on(table.ownerUserId),
    index("mailboxes_team_idx").on(table.teamId),
    index("mailboxes_alias_of_idx").on(table.aliasOf),
    uniqueIndex("mailboxes_catch_all_unique")
      .on(table.domain)
      .where(sql`${table.catchAll} = 1`),
    check(
      "mailboxes_primary_owner_check",
      sql`${table.isPrimary} = 0 OR ${table.ownerUserId} IS NOT NULL`
    ),
  ]
);

/**
 * Who may open each mailbox: the owner of a personal mailbox, or the members
 * of the team a shared inbox belongs to. Mailing lists, aliases and forwards
 * are never opened; their mail lands in other mailboxes. Derived, never written.
 */
export const mailboxAccess = sqliteView("mailbox_access", {
  mailboxId: text("mailbox_id").notNull(),
  userId: text("user_id").notNull(),
  canSend: integer("can_send", { mode: "boolean" }).notNull(),
}).as(sql`
  SELECT id AS mailbox_id, owner_user_id AS user_id, 1 AS can_send
  FROM mailboxes
  WHERE owner_user_id IS NOT NULL AND delivery = 'inbox'
  UNION ALL
  SELECT mailboxes.id, team_membership.user_id,
    team_membership.permissions IS NULL
      OR 'send_mail' IN (SELECT value FROM json_each(team_membership.permissions))
  FROM mailboxes
  INNER JOIN team_membership ON team_membership.team_id = mailboxes.team_id
  WHERE mailboxes.delivery = 'inbox'
`);

export const mailboxNotificationPreferences = sqliteTable(
  "mailbox_notification_preferences",
  {
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailboxes.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    primaryKey({ columns: [table.mailboxId, table.userId] }),
    index("mailbox_notification_preferences_user_idx").on(table.userId),
  ]
);

/**
 * Signatures: a person's own, used from their own mailboxes, or a team
 * address's, used by everyone sending from it. Exactly one owner is set.
 * Images are in R2 under `signatures/<owner id>/<content id>`.
 */
export const signatures = sqliteTable(
  "signatures",
  {
    userId: text("user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    mailboxId: text("mailbox_id").references(() => mailboxes.id, {
      onDelete: "cascade",
    }),
    /** As the editor wrote it; images are `cid:` references. */
    html: text("html").notNull(),
    /** The editor's plain-text version, for text bodies. */
    text: text("text").notNull(),
    images: text("images", { mode: "json" }).$type<RichImage[]>().notNull(),
    useOnNew: integer("use_on_new", { mode: "boolean" })
      .notNull()
      .default(true),
    useOnReply: integer("use_on_reply", { mode: "boolean" })
      .notNull()
      .default(true),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    uniqueIndex("signatures_user_idx").on(table.userId),
    uniqueIndex("signatures_mailbox_idx").on(table.mailboxId),
    check(
      "signatures_one_owner",
      sql`(${table.userId} is null) <> (${table.mailboxId} is null)`
    ),
  ]
);

/**
 * What people said about a sender in each mailbox (one row per message), so
 * every mailbox's classifier hears about spam reported elsewhere.
 * Per mailbox and address the latest stance wins: "not spam" replaces reports.
 */
export const senderReports = sqliteTable(
  "sender_reports",
  {
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailboxes.id, { onDelete: "cascade" }),
    emailId: text("email_id").notNull(),
    address: text("address").notNull(),
    domain: text("domain").notNull(),
    label: text("label", { enum: ["spam", "not_spam"] }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.mailboxId, table.emailId] }),
    index("sender_reports_domain_idx").on(table.domain, table.address),
  ]
);

/** Workspace-wide sender blocks: an address or `@domain`, applied at ingestion in every mailbox. */
export const blockedSenders = sqliteTable("blocked_senders", {
  pattern: text("pattern").primaryKey(),
  createdByUserId: text("created_by_user_id").references(() => users.id, {
    onDelete: "set null",
  }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * JMAP push subscriptions (RFC 8620 §7.2). Each belongs to the OAuth grant
 * that created it, so revoking the app's access removes it.
 */
export const jmapPushSubscriptions = sqliteTable(
  "jmap_push_subscriptions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    clientId: text("client_id").notNull(),
    deviceClientId: text("device_client_id").notNull(),
    url: text("url").notNull(),
    /** Web Push encryption keys (RFC 8291), base64url; both or neither. */
    p256dh: text("p256dh"),
    auth: text("auth"),
    verificationCode: text("verification_code").notNull(),
    verifiedAt: integer("verified_at", { mode: "timestamp_ms" }),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    /** Data types to push, or null for all. */
    typesJson: text("types_json", { mode: "json" }).$type<string[] | null>(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.clientId, table.userId],
      foreignColumns: [oidcGrants.clientId, oidcGrants.userId],
    }).onDelete("cascade"),
    uniqueIndex("jmap_push_subscriptions_device_unique").on(
      table.userId,
      table.deviceClientId
    ),
    index("jmap_push_subscriptions_expires_idx").on(table.expiresAt),
  ]
);

/**
 * Each mailbox's inbox counts, written by its Durable Object whenever its
 * mail changes, so mailbox lists read unread counts from D1 without waking
 * every mailbox. A person's unread count is `incomingCount` less their
 * `mailboxReadCounts.readCount` (no row: nothing read). `version` is the
 * mailbox's change counter the counts reflect.
 */
export const mailboxCounts = sqliteTable("mailbox_counts", {
  mailboxId: text("mailbox_id")
    .primaryKey()
    .references(() => mailboxes.id, { onDelete: "cascade" }),
  incomingCount: integer("incoming_count").notNull(),
  version: integer("version").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

/** How many of a mailbox's incoming inbox messages each person has read. */
export const mailboxReadCounts = sqliteTable(
  "mailbox_read_counts",
  {
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailboxes.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    readCount: integer("read_count").notNull(),
  },
  (table) => [primaryKey({ columns: [table.mailboxId, table.userId] })]
);

/**
 * Journal of the optional write-once mail archive (`Email({ archive })`,
 * worker/mail/archive.ts): one row per received delivery or sent message.
 * No foreign key, so the record outlives the mailbox. Open rows (pending,
 * failed) are retried by the hourly cron.
 */
export const mailArchiveEntries = sqliteTable(
  "mail_archive_entries",
  {
    /** The inbound delivery id, or the sent message's id. */
    id: text("id").primaryKey(),
    /** The mailbox, or for list mail the mailing list. */
    mailboxId: text("mailbox_id").notNull(),
    direction: text("direction", { enum: ["incoming", "outgoing"] }).notNull(),
    /**
     * Where a retry reads the message: received mail's raw copy in
     * MAIL_STORAGE (kept until it is archived), or a staged copy under
     * `archive-staging/`. Each stored outbound attempt has its own raw key.
     */
    sourceKey: text("source_key"),
    /** `abandoned`: given up (archive.ts), no longer retried. */
    status: text("status", {
      enum: ["pending", "archived", "failed", "abandoned"],
    })
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    archiveKey: text("archive_key").notNull(),
    sha256: text("sha256"),
    size: integer("size"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    archivedAt: integer("archived_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    index("mail_archive_entries_status_idx").on(table.status, table.createdAt),
    index("mail_archive_entries_source_idx").on(table.sourceKey),
    index("mail_archive_entries_mailbox_idx").on(table.mailboxId, table.status),
  ]
);

/**
 * Reports other mail servers send about the workspace's domains
 * (worker/reports): TLS reports (TLS-RPT) on mail delivered to it, and
 * DMARC aggregate reports on mail sent as it. One row per report and
 * domain, its counts summed and the detail as JSON; kept 180 days.
 */
export const deliveryReports = sqliteTable(
  "mail_delivery_reports",
  {
    id: text("id").primaryKey(),
    kind: text("kind", { enum: ["tls", "dmarc"] }).notNull(),
    /** The workspace's domain it is about. */
    domain: text("domain").notNull(),
    /** Who sent it, as it names itself (`Google LLC`). */
    reporter: text("reporter").notNull(),
    /** The domain the report came From, which DMARC verified. */
    reporterDomain: text("reporter_domain").notNull(),
    reportId: text("report_id").notNull(),
    beginsAt: integer("begins_at", { mode: "timestamp_ms" }).notNull(),
    endsAt: integer("ends_at", { mode: "timestamp_ms" }).notNull(),
    receivedAt: integer("received_at", { mode: "timestamp_ms" }).notNull(),
    /** TLS: sessions over TLS; DMARC: messages that passed. */
    passed: integer("passed").notNull(),
    /** TLS: sessions that failed; DMARC: messages that failed. */
    failed: integer("failed").notNull(),
    /** TLS: the failures; DMARC: the sending IPs (tls-rpt.ts, dmarc.ts). */
    details: text("details").notNull(),
  },
  (table) => [
    uniqueIndex("mail_delivery_reports_report_idx").on(
      table.kind,
      table.reporterDomain,
      table.reportId,
      table.domain
    ),
    index("mail_delivery_reports_ends_idx").on(table.endsAt),
    index("mail_delivery_reports_received_idx").on(
      table.kind,
      table.receivedAt
    ),
  ]
);
