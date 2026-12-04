/**
 * `@open-workspace/core/shared`: types and helpers a module uses on both
 * sides, in its Worker code and in the browser app. Nothing here touches
 * the Worker's runtime or the DOM.
 */
export type {
  PermissionDefinition,
  TeamPermissionDefinition,
  WorkspacePermission,
} from "./workspace";

export { hasWorkspacePermission, workspaceIconPath } from "./workspace";

export type { WebhookEventDeclaration } from "./webhooks";

export {
  isValidExternalEmailAddress,
  normalizeExternalEmailAddress,
} from "./email-address";

export { avatarSrc } from "./avatar";

export { D1_BOOKMARK_HEADER } from "./d1-bookmark";

export { coreQueueRoles } from "./queues";

export { InvariantError, invariant, required } from "./invariant";

/** The OAuth scope of administrator-only settings (branding, backups, a module's own). */
export { WORKSPACE_SCOPE } from "./oidc";

/** The OAuth scope that lets an app see people, teams and what they hold. */
export { PEOPLE_READ_SCOPE } from "./oidc";
