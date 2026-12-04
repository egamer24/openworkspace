/// <reference path="./workers-runtime.d.ts" />
/// <reference path="./bindings.d.ts" />
/**
 * `@open-workspace/core/module`: what a module's Worker code builds on. Its
 * `WorkspaceModule` contract, the session and permission middleware its
 * routes run behind, the shared D1 database, and the helpers for its HTTP
 * answers, MCP tools, webhooks and AI. Worker code only; types and helpers
 * the browser shares are in `@open-workspace/core/shared`.
 */

// The contract.
export type {
  BackupObjectInput,
  BackupRestoreItem,
  BackupRestoreObject,
  BackupRestoreResult,
  BackupSnapshot,
  McpToolRegistrar,
  ModuleBackup,
  ModuleEvent,
  ModuleEventHandler,
  ModuleOauthScopes,
  ModuleProtectedResource,
  ModuleResource,
  QueueConsumer,
  ScopedToolRegistrar,
  WorkspaceModule,
} from "./modules";

export type { AppEnv, SessionUser } from "./env";

// A module's events as MCP clients subscribe to them (`mcpEvents`).
export { mcpEvent, type McpEventDefinition } from "./events/definition";

// Signed-in requests: sessions, OAuth scopes, and permissions.
export {
  bearerToken,
  requireAdmin,
  requireAuth,
  requireAuthWith,
  requireSessionAuth,
} from "./auth/middleware";

export type { SessionCompanion } from "./auth/session";

export { oauthScope, oauthScopeAnyOf } from "./auth/oauth-scopes";

// A route acting on the person it names, e.g. a section of their card.
export {
  guardUserTarget,
  userTargetRefusal,
  type UserTargetRefusal,
} from "./admin/target-guard";

// A route that may change who may use which SSO app (an address someone
// signs in with): once it succeeded, the apps follow.
export { changesAccess } from "./admin/access-changes";

export {
  can,
  effectivePermissions,
  holdsScope,
  requestPermissions,
  requirePermission,
} from "./auth/permissions";

// A module's own OAuth protected resource (`protectedResources`), e.g. JMAP.
export {
  resourceAccessToken,
  resourceChallenge,
} from "./auth/protected-resource";

export { oidcIssuer } from "./oidc/keys";

// The workspace's D1 database: its client, and core's tables a module joins.
export { createDb, type Database } from "./db/client";

// What a module's statement hooks return, run in core's D1 batch.
export type { BatchStatement } from "./lib/batch";

// Lists longer than one statement binds: one JSON value for reads, slices for inserts.
export { inJsonList, insertRowSlices } from "./lib/batch";

// A write's unique conflict as the answer's message.
export {
  uniqueConflict,
  violatesConstraintOn,
  violatesUniqueConstraint,
} from "./db/errors";

// Backups: who a backed-up person is here, as core's restore decides it.
export {
  backedUpPeople,
  resolveBackedUpPeople,
  restoredReaderIds,
  type BackedUpPerson,
} from "./backups/people";

// Bytes in memory as an object for a snapshot's `putObject`.
export { backupObject } from "./backups/objects";

// Answers and input.
export { apiError, type ApiErrorCode } from "./lib/http";

export { zValidator } from "./lib/validator";

export {
  describeIssues,
  issuePath,
  issueProperties,
  type Issue,
} from "./lib/issues";

export { emailSchema } from "./auth/schemas";

export {
  overRateLimit,
  rateLimitedResponse,
  withinRateLimit,
} from "./lib/rate-limit";

export { timed } from "./lib/server-timing";

// Queues: a list of jobs sent in batches a queue takes.
export { sendInBatches } from "./lib/queue";

// A fetched response's body, read no further than a limit.
export { readBounded } from "./lib/stream";

// Where the Worker may send a request a user named: public hosts only.
export { assertPublicUrl } from "./lib/public-url";

// Push notifications to a person's devices, and the VAPID identity behind
// them for a module's own push (JMAP's).
export { sendPush, type PushNotification } from "./push/delivery";

export {
  isPublicPushEndpoint,
  vapidConfiguration,
  type VapidConfiguration,
} from "./push/vapid";

export {
  createId,
  addressParts,
  emailDomain,
  normalizeEmail,
  normalizeAddress,
} from "./lib/ids";

export {
  base64UrlToBytes,
  bytesToBase64Url,
  hashToken,
  randomToken,
} from "./lib/crypto";

// MCP tools: they call the module's own routes in-process.
export { AccountApiClient, apiPath } from "./mcp/account-client";

export {
  binaryResourceOutput,
  runBinaryResourceTool,
  runResourceLinkTool,
  runTool,
  toolError,
  toolOutput,
  toolResult,
  withId,
} from "./mcp/results";

export { entityIdSchema } from "./mcp/schemas";

// Webhooks.
export {
  deferWebhookTask,
  queueUserWebhookEvent,
  queueWebhookEvent,
  type WebhookDeliveryJob,
  type WebhookDispatchJob,
} from "./webhooks/service";

// Mail domains, as configured in `OpenWorkspace({ domains })`, primary first.
export {
  workspaceDomains,
  domainAllowed,
  domainRefusal,
  primaryDomain,
} from "./config/domains";

// AI, as configured in `OpenWorkspace({ ai })`.
export { aiFeatureEnabled, aiModel, type AiModel } from "./ai/models";

export {
  aiObjectRunner,
  type AiObjectRequest,
  type AiObjectRunner,
} from "./ai/generate";
