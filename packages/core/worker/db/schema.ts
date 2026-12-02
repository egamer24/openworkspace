import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  sqliteView,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";

import { accessLinkKinds } from "../../shared/auth";
import { oidcClientRegistrations } from "../../shared/oidc";
import { webhookDeliveryStatuses } from "../../shared/webhooks";
import type { WebhookEventType } from "../../shared/webhooks";
import { listPostingPolicies, mailboxDeliveries } from "../../shared/workspace";
import type { WorkspacePermission } from "../../shared/workspace";
import type { JsonObject } from "../lib/json";
import type {
  ChallengePayload,
  ClientAssertionKeys,
  OidcAuditDetail,
  WebhookEventSource,
} from "./json";

const timestamps = {
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .default(sql`(unixepoch() * 1000)`),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .default(sql`(unixepoch() * 1000)`),
};

export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    /** The avatar's key (shared/avatar.ts, auth/avatar.ts); null without one. */
    avatarId: text("avatar_id"),
    role: text("role", { enum: ["admin", "member"] })
      .notNull()
      .default("member"),
    status: text("status", { enum: ["invited", "active", "disabled"] })
      .notNull()
      .default("invited"),
    /** What a member may manage; administrators may manage everything. */
    permissions: text("permissions", { mode: "json" })
      .$type<WorkspacePermission[]>()
      .notNull()
      .default(sql`'[]'`),
    ...timestamps,
  },
  (table) => [
    index("users_status_idx").on(table.status),
    index("users_role_idx").on(table.role),
  ]
);

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .default(sql`(unixepoch() * 1000)`),
});

export const mailboxes = sqliteTable(
  "mailboxes",
  {
    id: text("id").primaryKey(),
    localPart: text("local_part").notNull(),
    /** One of `mailDomains` in alchemy.run.ts, lowercase; checked in code, not by a foreign key. */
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
    ...timestamps,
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
 * Each team's members: everyone active in the workspace for an "everyone"
 * team, otherwise the people added to it. Derived, never written.
 */
export const teamMembership = sqliteView("team_membership", {
  teamId: text("team_id").notNull(),
  userId: text("user_id").notNull(),
  canSend: integer("can_send", { mode: "boolean" }).notNull(),
}).as(sql`
  SELECT team_members.team_id, team_members.user_id, team_members.can_send
  FROM team_members
  INNER JOIN teams ON teams.id = team_members.team_id
  WHERE teams.everyone = 0
  UNION ALL
  SELECT teams.id, users.id, 1
  FROM teams
  INNER JOIN users ON users.status = 'active'
  WHERE teams.everyone = 1
`);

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
  SELECT mailboxes.id, team_membership.user_id, team_membership.can_send
  FROM mailboxes
  INNER JOIN team_membership ON team_membership.team_id = mailboxes.team_id
  WHERE mailboxes.delivery = 'inbox'
`);

export const passkeyCredentials = sqliteTable(
  "passkey_credentials",
  {
    credentialId: text("credential_id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    publicKey: text("public_key").notNull(),
    counter: integer("counter").notNull().default(0),
    transports: text("transports", { mode: "json" }).$type<string[]>(),
    deviceType: text("device_type", {
      enum: ["singleDevice", "multiDevice"],
    }).notNull(),
    backedUp: integer("backed_up", { mode: "boolean" })
      .notNull()
      .default(false),
    label: text("label"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
  },
  (table) => [index("passkey_credentials_user_idx").on(table.userId)]
);

export const accessLinks = sqliteTable(
  "access_links",
  {
    id: text("id").primaryKey(),
    kind: text("kind", { enum: accessLinkKinds }).notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    createdByUserId: text("created_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    consumedAt: integer("consumed_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    uniqueIndex("access_links_token_hash_unique").on(table.tokenHash),
    index("access_links_user_kind_idx").on(table.userId, table.kind),
    index("access_links_expiry_idx").on(table.expiresAt),
  ]
);

/**
 * A claim is inserted in the same D1 batch as the credential. The primary key
 * turns invitation and recovery redemption into an atomic, exactly-once
 * operation even if two WebAuthn ceremonies finish at the same time.
 */
export const accessLinkClaims = sqliteTable("access_link_claims", {
  accessLinkId: text("access_link_id")
    .primaryKey()
    .references(() => accessLinks.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  credentialId: text("credential_id").notNull(),
  claimedAt: integer("claimed_at", { mode: "timestamp_ms" })
    .notNull()
    .default(sql`(unixepoch() * 1000)`),
});

export const authChallenges = sqliteTable(
  "auth_challenges",
  {
    id: text("id").primaryKey(),
    challenge: text("challenge").notNull(),
    kind: text("kind", {
      enum: ["bootstrap", ...accessLinkKinds, "authentication"],
    }).notNull(),
    userId: text("user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    accessLinkId: text("access_link_id").references(() => accessLinks.id, {
      onDelete: "cascade",
    }),
    rpId: text("rp_id").notNull(),
    origin: text("origin").notNull(),
    payload: text("payload", { mode: "json" }).$type<ChallengePayload>(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    index("auth_challenges_expiry_idx").on(table.expiresAt),
    index("auth_challenges_user_idx").on(table.userId),
  ]
);

export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    userAgent: text("user_agent"),
    location: text("location"),
    ipAddress: text("ip_address"),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    uniqueIndex("sessions_token_hash_unique").on(table.tokenHash),
    index("sessions_user_created_idx").on(table.userId, table.createdAt),
    index("sessions_expiry_idx").on(table.expiresAt),
  ]
);

/**
 * Browsers that get the person's push notifications (`sendPush`), one row
 * per device: a browser has one subscription for the app, which every
 * module's notifications share.
 */
export const webPushSubscriptions = sqliteTable(
  "web_push_subscriptions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /**
     * The session that last registered the device. Not a foreign key:
     * expiry must not take the device's notifications with it, and the app
     * registers again on every start, which moves the row to the new
     * session. A session that ends otherwise (signed out, revoked, pushed
     * out) removes it.
     */
    sessionId: text("session_id").notNull(),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    uniqueIndex("web_push_subscriptions_endpoint_unique").on(table.endpoint),
    index("web_push_subscriptions_user_idx").on(table.userId),
    index("web_push_subscriptions_session_idx").on(table.sessionId),
  ]
);

export const webhookEndpoints = sqliteTable(
  "webhook_endpoints",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    url: text("url").notNull(),
    events: text("events", { mode: "json" })
      .$type<WebhookEventType[]>()
      .notNull(),
    /**
     * For mail events, the mailboxes whose mail it receives, as long as the
     * person who saved it (created_by_user_id) can open them. An endpoint
     * declared in alchemy.run.ts covers every mailbox.
     */
    mailboxIds: text("mailbox_ids", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    // Delivery needs the original secret to calculate an HMAC. It is never
    // returned again after create/rotate and is only read by the queue worker.
    signingSecret: text("signing_secret").notNull(),
    /** "deployment" when declared in alchemy.run.ts; the admin UI cannot edit it then. */
    managedBy: text("managed_by", { enum: ["deployment"] }),
    /** Whoever last saved it; its mailboxes' mail follows their access. */
    createdByUserId: text("created_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    ...timestamps,
  },
  (table) => [index("webhook_endpoints_enabled_idx").on(table.enabled)]
);

export const webhookDeliveries = sqliteTable(
  "webhook_deliveries",
  {
    id: text("id").primaryKey(),
    webhookId: text("webhook_id")
      .notNull()
      .references(() => webhookEndpoints.id, { onDelete: "cascade" }),
    eventId: text("event_id").notNull(),
    eventType: text("event_type").notNull(),
    source: text("source", { mode: "json" })
      .$type<WebhookEventSource>()
      .notNull(),
    status: text("status", { enum: webhookDeliveryStatuses })
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    responseStatus: integer("response_status"),
    responseBody: text("response_body"),
    error: text("error"),
    lastAttemptAt: integer("last_attempt_at", { mode: "timestamp_ms" }),
    deliveredAt: integer("delivered_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    uniqueIndex("webhook_deliveries_event_endpoint_unique").on(
      table.eventId,
      table.webhookId
    ),
    index("webhook_deliveries_webhook_created_idx").on(
      table.webhookId,
      table.createdAt
    ),
    index("webhook_deliveries_created_idx").on(table.createdAt),
  ]
);

export const oidcClients = sqliteTable(
  "oidc_clients",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    clientType: text("client_type", {
      enum: ["public", "confidential"],
    }).notNull(),
    secretHash: text("secret_hash"),
    redirectUris: text("redirect_uris", { mode: "json" })
      .$type<string[]>()
      .notNull(),
    postLogoutRedirectUris: text("post_logout_redirect_uris", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    /** OpenID Connect Back-Channel Logout: told when a person loses access. */
    backchannelLogoutUri: text("backchannel_logout_uri"),
    allowedOrigins: text("allowed_origins", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    allowedScopes: text("allowed_scopes", { mode: "json" })
      .$type<string[]>()
      .notNull(),
    trusted: integer("trusted", { mode: "boolean" }).notNull().default(false),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    /**
     * How the client came to exist: added by an administrator, registered
     * itself (RFC 7591), or identified by its metadata document URL
     * (Client ID Metadata Documents). Self-registered clients are MCP clients.
     */
    registration: text("registration", { enum: oidcClientRegistrations })
      .notNull()
      .default("admin"),
    /** When a metadata-document client's document was last fetched. */
    metadataFetchedAt: integer("metadata_fetched_at", { mode: "timestamp_ms" }),
    /**
     * A metadata-document client that authenticates with a signed JWT
     * (`private_key_jwt`): the keys its document names, as last fetched.
     * Null for a public client.
     */
    assertionKeys: text("assertion_keys", {
      mode: "json",
    }).$type<ClientAssertionKeys>(),
    /**
     * Whether authorization requests must carry PKCE (S256). On for every new
     * client; turned off only for apps that cannot send it.
     */
    requirePkce: integer("require_pkce", { mode: "boolean" })
      .notNull()
      .default(true),
    /** "deployment" when declared in alchemy.run.ts; the admin UI cannot edit it then. */
    managedBy: text("managed_by", { enum: ["deployment"] }),
    /** For self-registered clients, the workspace's first administrator. */
    createdByUserId: text("created_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
    ...timestamps,
  },
  (table) => [
    index("oidc_clients_enabled_idx").on(table.enabled),
    index("oidc_clients_created_by_idx").on(table.createdByUserId),
  ]
);

export const samlApplications = sqliteTable(
  "saml_applications",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    entityId: text("entity_id").notNull(),
    acsUrl: text("acs_url").notNull(),
    nameIdFormat: text("name_id_format", {
      enum: ["email", "persistent"],
    })
      .notNull()
      .default("email"),
    emailAttributeName: text("email_attribute_name").notNull(),
    nameAttributeName: text("name_attribute_name").notNull(),
    groupsAttributeName: text("groups_attribute_name"),
    signResponse: integer("sign_response", { mode: "boolean" })
      .notNull()
      .default(true),
    requireSignedAuthnRequests: integer("require_signed_authn_requests", {
      mode: "boolean",
    })
      .notNull()
      .default(false),
    spSigningCertificate: text("sp_signing_certificate"),
    allowIdpInitiated: integer("allow_idp_initiated", { mode: "boolean" })
      .notNull()
      .default(true),
    /** Optional given-name and family-name attributes, split from the person's name. */
    firstNameAttributeName: text("first_name_attribute_name"),
    lastNameAttributeName: text("last_name_attribute_name"),
    /** "deployment" when declared in alchemy.run.ts; the admin UI cannot edit it then. */
    managedBy: text("managed_by", { enum: ["deployment"] }),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    createdByUserId: text("created_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("saml_applications_entity_id_unique").on(table.entityId),
    index("saml_applications_enabled_idx").on(table.enabled),
    index("saml_applications_created_by_idx").on(table.createdByUserId),
  ]
);

export const samlPairwiseSubjects = sqliteTable(
  "saml_pairwise_subjects",
  {
    applicationId: text("application_id")
      .notNull()
      .references(() => samlApplications.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    nameId: text("name_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    primaryKey({ columns: [table.applicationId, table.userId] }),
    uniqueIndex("saml_pairwise_subjects_name_id_unique").on(table.nameId),
    index("saml_pairwise_subjects_user_idx").on(table.userId),
  ]
);

export const teams = sqliteTable(
  "teams",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    /** Stable name released to SSO applications in the groups claim. */
    slug: text("slug").notNull(),
    description: text("description"),
    /** Everyone active in the workspace belongs; team_members is ignored. */
    everyone: integer("everyone", { mode: "boolean" }).notNull().default(false),
    createdByUserId: text("created_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("teams_slug_unique").on(table.slug),
    index("teams_name_idx").on(table.name),
  ]
);

export const teamMembers = sqliteTable(
  "team_members",
  {
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Whether this member may send from the team's mailboxes. */
    canSend: integer("can_send", { mode: "boolean" }).notNull().default(true),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    primaryKey({ columns: [table.teamId, table.userId] }),
    index("team_members_user_idx").on(table.userId),
  ]
);

/** Teams whose members may sign in to an OIDC client, and how each is named to it. */
export const oidcClientAccessTeams = sqliteTable(
  "oidc_client_access_teams",
  {
    clientId: text("client_id")
      .notNull()
      .references(() => oidcClients.id, { onDelete: "cascade" }),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    /**
     * What the app receives for this team in groups: this value, or else the
     * team's handle. Everyone is sent only with a value.
     */
    sentAs: text("sent_as"),
  },
  (table) => [
    primaryKey({ columns: [table.clientId, table.teamId] }),
    index("oidc_client_access_teams_team_idx").on(table.teamId),
  ]
);

/** Teams whose members may sign in to a SAML application, and how each is named to it. */
export const samlApplicationAccessTeams = sqliteTable(
  "saml_application_access_teams",
  {
    applicationId: text("application_id")
      .notNull()
      .references(() => samlApplications.id, { onDelete: "cascade" }),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    /**
     * What the app receives for this team in groups: this value, or else the
     * team's handle. Everyone is sent only with a value.
     */
    sentAs: text("sent_as"),
  },
  (table) => [
    primaryKey({ columns: [table.applicationId, table.teamId] }),
    index("saml_application_access_teams_team_idx").on(table.teamId),
  ]
);

/**
 * Who may sign in to each OIDC client: active members of its access teams.
 * Clients that registered themselves (MCP) are open to everyone active.
 */
export const oidcClientAccess = sqliteView("oidc_client_access", {
  clientId: text("client_id").notNull(),
  userId: text("user_id").notNull(),
}).as(sql`
  SELECT oidc_client_access_teams.client_id, team_membership.user_id
  FROM oidc_client_access_teams
  INNER JOIN team_membership ON team_membership.team_id = oidc_client_access_teams.team_id
  INNER JOIN users ON users.id = team_membership.user_id AND users.status = 'active'
  UNION
  SELECT oidc_clients.id, users.id
  FROM oidc_clients
  INNER JOIN users ON users.status = 'active'
  WHERE oidc_clients.registration <> 'admin'
`);

/** Who may sign in to each SAML application: active members of its access teams. */
export const samlApplicationAccess = sqliteView("saml_application_access", {
  applicationId: text("application_id").notNull(),
  userId: text("user_id").notNull(),
}).as(sql`
  SELECT DISTINCT saml_application_access_teams.application_id, team_membership.user_id
  FROM saml_application_access_teams
  INNER JOIN team_membership ON team_membership.team_id = saml_application_access_teams.team_id
  INNER JOIN users ON users.id = team_membership.user_id AND users.status = 'active'
`);

/**
 * SCIM 2.0 provisioning from this workspace into one SSO application: its
 * people and the teams it may see are created, updated, and deactivated there.
 */
export const scimConnections = sqliteTable(
  "scim_connections",
  {
    id: text("id").primaryKey(),
    oidcClientId: text("oidc_client_id").references(() => oidcClients.id, {
      onDelete: "cascade",
    }),
    samlApplicationId: text("saml_application_id").references(
      () => samlApplications.id,
      { onDelete: "cascade" }
    ),
    /** The application's SCIM base URL, without /Users or /Groups. */
    baseUrl: text("base_url").notNull(),
    // Sync sends it as a bearer token; it is never returned after it is set.
    token: text("token").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    /** Keeps two syncs of one connection from running at once. */
    leaseUntil: integer("lease_until", { mode: "timestamp_ms" }),
    /** Latest pending request, cleared by the completed pass that claimed it. */
    syncRequestedAt: integer("sync_requested_at", { mode: "timestamp_ms" }),
    lastSyncAt: integer("last_sync_at", { mode: "timestamp_ms" }),
    lastSuccessAt: integer("last_success_at", { mode: "timestamp_ms" }),
    lastError: text("last_error"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("scim_connections_oidc_client_unique").on(table.oidcClientId),
    uniqueIndex("scim_connections_saml_application_unique").on(
      table.samlApplicationId
    ),
  ]
);

/** What a SCIM connection has created in the application, and as what. */
export const scimResources = sqliteTable(
  "scim_resources",
  {
    connectionId: text("connection_id")
      .notNull()
      .references(() => scimConnections.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["user", "group"] }).notNull(),
    /** A user or team id; the row outlives them so the remote copy can be removed. */
    localId: text("local_id").notNull(),
    remoteId: text("remote_id").notNull(),
    /** Hash of the last payload the application accepted. */
    hash: text("hash").notNull(),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    primaryKey({ columns: [table.connectionId, table.kind, table.localId] }),
  ]
);

/**
 * A change the application refused (HTTP 400, 409 or 422), kept so the same
 * payload isn't sent again on every run, spending the run's requests before
 * the rest (groups come last) get theirs. A different payload is tried
 * again; so is everything after "Sync now" or a change of the connection.
 */
export const scimRejections = sqliteTable(
  "scim_rejections",
  {
    connectionId: text("connection_id")
      .notNull()
      .references(() => scimConnections.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["user", "group"] }).notNull(),
    localId: text("local_id").notNull(),
    /** Hash of the payload refused. */
    hash: text("hash").notNull(),
    error: text("error").notNull(),
    rejectedAt: integer("rejected_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.connectionId, table.kind, table.localId] }),
  ]
);

export const samlAuthnRequests = sqliteTable(
  "saml_authn_requests",
  {
    id: text("id").primaryKey(),
    applicationId: text("application_id")
      .notNull()
      .references(() => samlApplications.id, { onDelete: "cascade" }),
    userId: text("user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    spRequestId: text("sp_request_id"),
    acsUrl: text("acs_url").notNull(),
    relayState: text("relay_state"),
    requestedSpNameQualifier: text("requested_sp_name_qualifier"),
    allowNameIdCreation: integer("allow_name_id_creation", { mode: "boolean" })
      .notNull()
      .default(false),
    status: text("status", {
      enum: ["awaiting_login", "authenticated", "responded"],
    })
      .notNull()
      .default("awaiting_login"),
    browserSecretHash: text("browser_secret_hash"),
    authTime: integer("auth_time", { mode: "timestamp_ms" }),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    uniqueIndex("saml_authn_requests_sp_request_unique").on(
      table.applicationId,
      table.spRequestId
    ),
    index("saml_authn_requests_expiry_idx").on(table.expiresAt),
    index("saml_authn_requests_user_idx").on(table.userId),
    index("saml_authn_requests_status_idx").on(table.status),
  ]
);

export const oidcAuthorizationRequests = sqliteTable(
  "oidc_authorization_requests",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oidcClients.id, { onDelete: "cascade" }),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    status: text("status", {
      enum: ["awaiting_login", "authenticated", "awaiting_consent"],
    })
      .notNull()
      .default("awaiting_consent"),
    browserSecretHash: text("browser_secret_hash"),
    forceConsent: integer("force_consent", { mode: "boolean" })
      .notNull()
      .default(false),
    redirectUri: text("redirect_uri").notNull(),
    scopes: text("scopes", { mode: "json" }).$type<string[]>().notNull(),
    /** RFC 8707: the resource (the MCP endpoint or a module's, e.g. JMAP) the token is for; null for sign-in only. */
    resource: text("resource"),
    state: text("state"),
    nonce: text("nonce"),
    codeChallenge: text("code_challenge").notNull(),
    authTime: integer("auth_time", { mode: "timestamp_ms" }),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    index("oidc_authorization_requests_expiry_idx").on(table.expiresAt),
    index("oidc_authorization_requests_user_idx").on(table.userId),
    index("oidc_authorization_requests_status_idx").on(table.status),
  ]
);

/**
 * The `jti` of each client assertion an app signed in with
 * (`private_key_jwt`), kept until it expires so it is used once.
 */
export const oidcClientAssertions = sqliteTable(
  "oidc_client_assertions",
  {
    clientId: text("client_id")
      .notNull()
      .references(() => oidcClients.id, { onDelete: "cascade" }),
    jti: text("jti").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.clientId, table.jti] }),
    index("oidc_client_assertions_expires_idx").on(table.expiresAt),
  ]
);

export const oidcAuthorizationCodes = sqliteTable(
  "oidc_authorization_codes",
  {
    tokenHash: text("token_hash").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oidcClients.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    redirectUri: text("redirect_uri").notNull(),
    scopes: text("scopes", { mode: "json" }).$type<string[]>().notNull(),
    /** RFC 8707: the resource (the MCP endpoint or a module's, e.g. JMAP) the token is for; null for sign-in only. */
    resource: text("resource"),
    nonce: text("nonce"),
    codeChallenge: text("code_challenge").notNull(),
    authTime: integer("auth_time", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    usedAt: integer("used_at", { mode: "timestamp_ms" }),
    issuedAccessTokenHash: text("issued_access_token_hash"),
    issuedRefreshFamilyId: text("issued_refresh_family_id"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    index("oidc_authorization_codes_expiry_idx").on(table.expiresAt),
    index("oidc_authorization_codes_user_client_idx").on(
      table.userId,
      table.clientId
    ),
  ]
);

export const oidcGrants = sqliteTable(
  "oidc_grants",
  {
    clientId: text("client_id")
      .notNull()
      .references(() => oidcClients.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    scopes: text("scopes", { mode: "json" }).$type<string[]>().notNull(),
    /** Scopes the app asked for and the person left unchecked; asked again, they stay unchecked. */
    declinedScopes: text("declined_scopes", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    grantedAt: integer("granted_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    primaryKey({ columns: [table.clientId, table.userId] }),
    index("oidc_grants_user_idx").on(table.userId),
  ]
);

export const oidcAccessTokens = sqliteTable(
  "oidc_access_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    familyId: text("family_id").notNull(),
    clientId: text("client_id")
      .notNull()
      .references(() => oidcClients.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    scopes: text("scopes", { mode: "json" }).$type<string[]>().notNull(),
    /** RFC 8707: the resource (the MCP endpoint or a module's, e.g. JMAP) the token is for; null for sign-in only. */
    resource: text("resource"),
    authTime: integer("auth_time", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    index("oidc_access_tokens_expiry_idx").on(table.expiresAt),
    index("oidc_access_tokens_family_idx").on(table.familyId),
    index("oidc_access_tokens_user_client_idx").on(
      table.userId,
      table.clientId
    ),
  ]
);

export const oidcRefreshTokens = sqliteTable(
  "oidc_refresh_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    familyId: text("family_id").notNull(),
    clientId: text("client_id")
      .notNull()
      .references(() => oidcClients.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    scopes: text("scopes", { mode: "json" }).$type<string[]>().notNull(),
    /** RFC 8707: the resource (the MCP endpoint or a module's, e.g. JMAP) the token is for; null for sign-in only. */
    resource: text("resource"),
    authTime: integer("auth_time", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    usedAt: integer("used_at", { mode: "timestamp_ms" }),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    replacedByTokenHash: text("replaced_by_token_hash"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    index("oidc_refresh_tokens_family_idx").on(table.familyId),
    index("oidc_refresh_tokens_expiry_idx").on(table.expiresAt),
    index("oidc_refresh_tokens_user_client_idx").on(
      table.userId,
      table.clientId
    ),
  ]
);

export const oidcAuditEvents = sqliteTable(
  "oidc_audit_events",
  {
    id: text("id").primaryKey(),
    eventType: text("event_type").notNull(),
    actorUserId: text("actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    subjectUserId: text("subject_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    clientId: text("client_id"),
    detail: text("detail", { mode: "json" }).$type<OidcAuditDetail>(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    index("oidc_audit_events_created_idx").on(table.createdAt),
    index("oidc_audit_events_client_idx").on(table.clientId),
  ]
);

export type User = typeof users.$inferSelect;

export type Mailbox = typeof mailboxes.$inferSelect;

/**
 * One row per snapshot in BACKUP_STORAGE (worker/backups/job.ts). `module`
 * and `cursor` are where the hourly job resumes: the module whose part it is
 * writing, and that module's own position. With no module left it prunes
 * old snapshots and, once a week, objects no kept snapshot lists (`swept`).
 */
export const backupRuns = sqliteTable(
  "backup_runs",
  {
    /** When it started, e.g. 2026-03-10T041700.000Z: its folder in the bucket. */
    id: text("id").primaryKey(),
    status: text("status", {
      enum: ["running", "completed", "failed"],
    }).notNull(),
    module: text("module"),
    cursor: text("cursor"),
    /** Numbers each batch's files, so a repeated batch overwrites its own. */
    part: integer("part").notNull().default(0),
    itemCount: integer("item_count").notNull().default(0),
    newObjectCount: integer("new_object_count").notNull().default(0),
    newObjectBytes: integer("new_object_bytes").notNull().default(0),
    errors: text("errors", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    swept: integer("swept", { mode: "boolean" }).notNull().default(false),
    leaseUntil: integer("lease_until", { mode: "timestamp_ms" }),
    /** Null until the first batch commits. */
    lastProgressAt: integer("last_progress_at", { mode: "timestamp_ms" }),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  },
  // One run at a time: a second start conflicts here.
  (table) => [
    uniqueIndex("backup_runs_one_running")
      .on(table.status)
      .where(sql`${table.status} = 'running'`),
  ]
);

/**
 * The workspace's events as MCP clients read them (the MCP Events
 * extension, worker/events): one row per event, with the small payload an
 * agent gets, kept seven days. `seq` is a subscription's cursor.
 */
export const eventJournal = sqliteTable(
  "event_journal",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    eventId: text("event_id").notNull(),
    eventType: text("event_type").notNull(),
    /** A mailbox event's mailbox; whose mail it is decides who may read it. */
    mailboxId: text("mailbox_id"),
    data: text("data", { mode: "json" }).$type<JsonObject>().notNull(),
    occurredAt: integer("occurred_at", { mode: "timestamp_ms" }).notNull(),
    journaledAt: integer("journaled_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    uniqueIndex("event_journal_event_unique").on(table.eventId),
    index("event_journal_type_seq_idx").on(table.eventType, table.seq),
    index("event_journal_journaled_idx").on(table.journaledAt),
  ]
);

/**
 * How far cleanup has removed each event type from the journal: a cursor
 * before `throughSeq` missed events of that type.
 */
export const eventJournalPruned = sqliteTable("event_journal_pruned", {
  eventType: text("event_type").primaryKey(),
  throughSeq: integer("through_seq").notNull(),
});

/**
 * An MCP client's webhook subscription to an event (`events/subscribe`):
 * who asked (the person and the app), where it delivers, and what it
 * listens for. `id` is derived from those, so subscribing again refreshes
 * it. `position` is how far the journal has been matched against it.
 */
export const eventSubscriptions = sqliteTable(
  "event_subscriptions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    clientId: text("client_id")
      .notNull()
      .references(() => oidcClients.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    eventType: text("event_type").notNull(),
    arguments: text("arguments", { mode: "json" })
      .$type<JsonObject>()
      .notNull(),
    /** The client's Standard Webhooks secret, `whsec_...`. */
    secret: text("secret").notNull(),
    /** The secret it replaced, still signed with until `previousSecretUntil`. */
    previousSecret: text("previous_secret"),
    previousSecretUntil: integer("previous_secret_until", {
      mode: "timestamp_ms",
    }),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    position: integer("position").notNull(),
    /** When access was lost; it then only sends its `terminated` envelope. */
    terminatedAt: integer("terminated_at", { mode: "timestamp_ms" }),
    lastDeliveryAt: integer("last_delivery_at", { mode: "timestamp_ms" }),
    lastError: text("last_error"),
    failedSince: integer("failed_since", { mode: "timestamp_ms" }),
    ...timestamps,
  },
  (table) => [
    index("event_subscriptions_type_idx").on(table.eventType),
    index("event_subscriptions_user_idx").on(table.userId),
    index("event_subscriptions_expiry_idx").on(table.expiresAt),
  ]
);

/**
 * A POST to a subscription's URL: an event (`seq`, its payload read from
 * the journal) or a control envelope (`body`). `id` is its `webhook-id`.
 */
export const eventDeliveries = sqliteTable(
  "event_deliveries",
  {
    id: text("id").primaryKey(),
    subscriptionId: text("subscription_id")
      .notNull()
      .references(() => eventSubscriptions.id, { onDelete: "cascade" }),
    seq: integer("seq"),
    body: text("body", { mode: "json" }).$type<JsonObject>(),
    status: text("status", { enum: webhookDeliveryStatuses })
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    uniqueIndex("event_deliveries_subscription_seq_unique").on(
      table.subscriptionId,
      table.seq
    ),
    index("event_deliveries_status_idx").on(
      table.subscriptionId,
      table.status,
      table.seq
    ),
    index("event_deliveries_created_idx").on(table.createdAt),
  ]
);

/**
 * A webhook URL's verification challenge for this person and app: once
 * answered, their subscriptions to it skip the challenge for a day; when
 * sent, it counts toward the limits on challenges.
 */
export const eventEndpointVerifications = sqliteTable(
  "event_endpoint_verifications",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    clientId: text("client_id")
      .notNull()
      .references(() => oidcClients.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    /** The URL's host, to limit challenges per destination. */
    host: text("host").notNull(),
    /** When the endpoint last echoed a challenge; null until it has. */
    verifiedAt: integer("verified_at", { mode: "timestamp_ms" }),
    /** When the last challenge was sent, answered or not. */
    attemptedAt: integer("attempted_at", { mode: "timestamp_ms" }).notNull(),
    /** When a challenge last went unanswered or wrong; null when none has. */
    failedAt: integer("failed_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.clientId, table.url] }),
    index("event_endpoint_verifications_user_idx").on(
      table.userId,
      table.attemptedAt
    ),
    index("event_endpoint_verifications_host_idx").on(
      table.host,
      table.attemptedAt
    ),
  ]
);
