import { z } from "zod";

import { ACCESS_SCOPE, PEOPLE_READ_SCOPE } from "../../shared/oidc";
import {
  createInvitationSchema,
  createOidcClientSchema,
  teamInputSchema,
  teamUpdateSchema,
  updateOidcClientSchema,
  updateUserSchema,
} from "../admin/schemas";
import type { ScopedToolRegistrar } from "../modules";
import { webhookEndpointInputSchema } from "../webhooks/schemas";
import type { AccountApiClient } from "./account-client";
import { runTool, toolOutput, withId } from "./results";
import { entityIdSchema } from "./schemas";

/** What a change answers with: only that it was made. */
const done = toolOutput({});

const webhookOutput = withId({
  name: z.string(),
  url: z.string(),
  events: z.array(z.string()),
  enabled: z.boolean(),
});

const webhookSecretOutput = toolOutput({
  webhook: webhookOutput,
  signingSecret: z.string().describe("Shown only now"),
});

const accessLinkOutput = toolOutput({
  accessLink: z.looseObject({
    kind: z.enum(["invitation", "recovery"]),
    url: z.string(),
    expiresAt: z.string(),
    userId: z.string(),
  }),
});

const administrationOutput = toolOutput({
  permissions: z
    .array(z.string())
    .describe(
      "The sections you may administer; sections outside it come back empty. Administrator-only powers (admin.workspace, admin.access) are not sections: see scopes"
    ),
  scopes: z
    .array(z.string())
    .describe("The scopes this app was granted that you may use now"),
  domains: z.array(z.string()),
  teamPermissions: z
    .array(z.looseObject({ id: z.string(), description: z.string() }))
    .describe("What a team's members can be given, each per member"),
  users: z.array(withId({ name: z.string(), role: z.string() })),
  teams: z.array(
    withId({
      name: z.string(),
      members: z.array(
        z.looseObject({
          userId: z.string(),
          permissions: z
            .array(z.string())
            .describe(
              "What the member may do with the team's things, e.g. send_mail"
            ),
        })
      ),
    })
  ),
  oidcClients: z.array(withId({ name: z.string() })),
  samlApplications: z.array(withId({ name: z.string() })),
});

const webhookListOutput = toolOutput({
  webhooks: z.array(
    webhookOutput.extend({
      resources: z.array(
        withId({ label: z.string().nullable(), available: z.boolean() })
      ),
    })
  ),
  deliveries: z.array(
    withId({ webhookId: z.string(), eventType: z.string(), status: z.string() })
  ),
  resources: z
    .array(
      z.looseObject({
        kind: z.string(),
        label: z.string(),
        items: z.array(withId({ label: z.string() })),
      })
    )
    .describe(
      "What you may choose for events about each kind of thing, e.g. mailboxes for email.received"
    ),
});

const adminWrite = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

/**
 * Administration tools. Each declares the scope it needs; the person's own
 * permissions then decide, in the API, what it may change.
 */
export function registerAdminTools(
  tool: ScopedToolRegistrar,
  api: AccountApiClient,
  scopes: readonly string[]
) {
  tool(PEOPLE_READ_SCOPE)(
    "get_administration",
    {
      outputSchema: administrationOutput,
      title: "Get account administration",
      description:
        "List what you may administer: the workspace's domains, people with what they may manage, teams and their members, and SSO applications with the teams that may use them. Sections you have no permission for come back empty. Modules list their own, such as addresses (list_addresses).",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    () =>
      runTool(async () => ({
        ...(await api.json("/admin/state")),
        scopes: [...scopes],
      }))
  );

  tool("admin.webhooks")(
    "list_webhooks",
    {
      outputSchema: webhookListOutput,
      title: "List account webhooks",
      description:
        "List webhook endpoints with their 50 most recent deliveries, and what you may choose for events about a mailbox or another resource. Each endpoint lists its resources; one marked unavailable no longer gets events because whoever saved the endpoint can't open it.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    () => runTool(() => api.json("/admin/webhooks"))
  );

  tool("admin.webhooks")(
    "create_webhook",
    {
      outputSchema: webhookSecretOutput,
      title: "Create account webhook",
      description:
        "Create an endpoint. Events about a resource (such as email.received, about a mailbox) need resourceIds: ones you can open (list_webhooks lists them), whose events are sent only while you can open them. The signing secret is returned once.",
      inputSchema: webhookEndpointInputSchema,
      annotations: { ...adminWrite, openWorldHint: true },
    },
    (input) =>
      runTool(() =>
        api.json("/admin/webhooks", {
          method: "POST",
          json: input,
        })
      )
  );

  tool("admin.webhooks")(
    "update_webhook",
    {
      outputSchema: toolOutput({ webhook: webhookOutput }),
      title: "Update account webhook",
      description:
        "Replace an endpoint's settings. You become the person its resources' events follow, so resourceIds must all be ones you can open.",
      inputSchema: z.object({
        webhookId: entityIdSchema,
        ...webhookEndpointInputSchema.shape,
      }),
      annotations: {
        ...adminWrite,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    ({ webhookId, ...input }) =>
      runTool(() =>
        api.json(`/admin/webhooks/${encodeURIComponent(webhookId)}`, {
          method: "PUT",
          json: input,
        })
      )
  );

  tool("admin.webhooks")(
    "delete_webhook",
    {
      outputSchema: done,
      title: "Delete account webhook",
      inputSchema: z.object({ webhookId: entityIdSchema }),
      annotations: {
        ...adminWrite,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    ({ webhookId }) =>
      runTool(() =>
        api.json(`/admin/webhooks/${encodeURIComponent(webhookId)}`, {
          method: "DELETE",
        })
      )
  );

  tool("admin.webhooks")(
    "rotate_webhook_secret",
    {
      outputSchema: webhookSecretOutput,
      title: "Rotate webhook signing secret",
      description:
        "Invalidate the current secret and return its replacement once.",
      inputSchema: z.object({ webhookId: entityIdSchema }),
      annotations: {
        ...adminWrite,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    ({ webhookId }) =>
      runTool(() =>
        api.json(
          `/admin/webhooks/${encodeURIComponent(webhookId)}/rotate-secret`,
          { method: "POST" }
        )
      )
  );

  tool("admin.webhooks")(
    "send_webhook_test",
    {
      outputSchema: done,
      title: "Send webhook test",
      inputSchema: z.object({ webhookId: entityIdSchema }),
      annotations: { ...adminWrite, openWorldHint: true },
    },
    ({ webhookId }) =>
      runTool(() =>
        api.json(`/admin/webhooks/${encodeURIComponent(webhookId)}/test`, {
          method: "POST",
        })
      )
  );

  tool("admin.people")(
    "invite_user",
    {
      outputSchema: accessLinkOutput,
      title: "Invite user",
      description:
        "Create a member account (with what the modules set up for them, such as a personal mailbox) and a one-time invitation link.",
      inputSchema: createInvitationSchema,
      annotations: adminWrite,
    },
    (input) =>
      runTool(() =>
        api.json("/admin/invitations", {
          method: "POST",
          json: input,
        })
      )
  );

  tool(["admin.people", ACCESS_SCOPE])(
    "create_user_access_link",
    {
      outputSchema: accessLinkOutput,
      title: "Create user recovery link",
      description:
        "Revoke older recovery links and create a new one-time account recovery URL.",
      inputSchema: z.object({ userId: entityIdSchema }),
      annotations: { ...adminWrite, destructiveHint: true },
    },
    ({ userId }) =>
      runTool(() =>
        api.json(`/admin/users/${encodeURIComponent(userId)}/access-link`, {
          method: "POST",
        })
      )
  );

  tool("admin.people")(
    "update_user",
    {
      outputSchema: done,
      title: "Update user",
      description:
        "Rename, disable, or reactivate a user. Promoting, demoting, and setting what a member may manage need the admin.access scope and an administrator. Disabling revokes active access.",
      inputSchema: z.object({
        userId: entityIdSchema,
        ...updateUserSchema.shape,
      }),
      annotations: {
        ...adminWrite,
        destructiveHint: true,
        idempotentHint: true,
      },
    },
    ({ userId, ...input }) =>
      runTool(() =>
        api.json(`/admin/users/${encodeURIComponent(userId)}`, {
          method: "PATCH",
          json: input,
        })
      )
  );

  tool("admin.apps")(
    "create_oidc_application",
    {
      outputSchema: toolOutput({
        clientId: z.string(),
        clientSecret: z
          .string()
          .nullable()
          .describe("Shown once; null for a public client"),
      }),
      title: "Create OIDC application",
      description:
        "Register an OIDC client. Members of accessTeamIds may sign in (the Everyone team admits everyone). Confidential client secrets are returned once.",
      inputSchema: createOidcClientSchema,
      annotations: adminWrite,
    },
    (input) =>
      runTool(() =>
        api.json("/admin/oidc-clients", {
          method: "POST",
          json: input,
        })
      )
  );

  tool("admin.apps")(
    "update_oidc_application",
    {
      outputSchema: done,
      title: "Update OIDC application",
      description:
        "Update the supplied OIDC application settings or assignments.",
      inputSchema: z.object({
        clientId: entityIdSchema,
        ...updateOidcClientSchema.shape,
      }),
      annotations: { ...adminWrite, idempotentHint: true },
    },
    ({ clientId, ...input }) =>
      runTool(() =>
        api.json(`/admin/oidc-clients/${encodeURIComponent(clientId)}`, {
          method: "PATCH",
          json: input,
        })
      )
  );

  tool("admin.apps")(
    "delete_oidc_application",
    {
      outputSchema: done,
      title: "Delete OIDC application",
      inputSchema: z.object({ clientId: entityIdSchema }),
      annotations: {
        ...adminWrite,
        destructiveHint: true,
        idempotentHint: true,
      },
    },
    ({ clientId }) =>
      runTool(() =>
        api.json(`/admin/oidc-clients/${encodeURIComponent(clientId)}`, {
          method: "DELETE",
        })
      )
  );

  tool("admin.apps")(
    "rotate_oidc_application_secret",
    {
      outputSchema: toolOutput({ clientSecret: z.string() }),
      title: "Rotate OIDC application secret",
      description:
        "Replace a confidential OIDC client's secret and return the new secret once.",
      inputSchema: z.object({ clientId: entityIdSchema }),
      annotations: { ...adminWrite, destructiveHint: true },
    },
    ({ clientId }) =>
      runTool(() =>
        api.json(
          `/admin/oidc-clients/${encodeURIComponent(clientId)}/rotate-secret`,
          { method: "POST" }
        )
      )
  );

  tool("admin.teams")(
    "create_team",
    {
      outputSchema: toolOutput({ teamId: z.string() }),
      title: "Create team",
      description:
        "Create a team. Its members share what it holds, such as mailboxes; its handle is released to SSO applications in the groups claim. Set everyone to include every active person automatically.",
      inputSchema: teamInputSchema,
      annotations: adminWrite,
    },
    (input) =>
      runTool(() =>
        api.json("/admin/teams", {
          method: "POST",
          json: input,
        })
      )
  );

  tool("admin.teams")(
    "update_team",
    {
      outputSchema: done,
      title: "Update team",
      description:
        "Change a team's details (only the fields given), and add or remove members: members.added adds people or changes their team permissions (each permission in get_administration's teamPermissions; every one when left out), members.removed takes people off (both ignored when everyone is set). Members gain or lose access to what the team holds, such as its mailboxes, and its SSO applications immediately.",
      inputSchema: z.object({
        teamId: entityIdSchema,
        ...teamUpdateSchema.shape,
      }),
      annotations: { ...adminWrite, idempotentHint: true },
    },
    ({ teamId, ...input }) =>
      runTool(() =>
        api.json(`/admin/teams/${encodeURIComponent(teamId)}`, {
          method: "PATCH",
          json: input,
        })
      )
  );

  tool("admin.teams")(
    "delete_team",
    {
      outputSchema: done,
      title: "Delete team",
      description:
        "Delete a team that holds nothing any more, such as mailboxes: move or delete those first.",
      inputSchema: z.object({ teamId: entityIdSchema }),
      annotations: {
        ...adminWrite,
        destructiveHint: true,
        idempotentHint: true,
      },
    },
    ({ teamId }) =>
      runTool(() =>
        api.json(`/admin/teams/${encodeURIComponent(teamId)}`, {
          method: "DELETE",
        })
      )
  );
}
