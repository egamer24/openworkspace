import type {
  AccountApiClient,
  ScopedToolRegistrar,
} from "@open-workspace/core/module";
import {
  entityIdSchema,
  runTool,
  toolOutput,
  withId,
} from "@open-workspace/core/module";
import { PEOPLE_READ_SCOPE } from "@open-workspace/core/shared";
import { z } from "zod";

import {
  createMailboxSchema,
  updateMailboxSchema,
} from "../admin/address-schemas";

/** What a change answers with: only that it was made. */
const done = toolOutput({});

const adminWrite = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

/**
 * The workspace's addresses, for whoever manages people or teams: listing
 * them, and creating, changing and deleting a person's or a team's.
 */
export function registerAddressTools(
  tool: ScopedToolRegistrar,
  api: AccountApiClient
) {
  tool(PEOPLE_READ_SCOPE)(
    "list_addresses",
    {
      outputSchema: toolOutput({
        mailboxes: z.array(
          withId({
            address: z.string(),
            kind: z.enum(["personal", "shared"]),
            delivery: z.string(),
          })
        ),
        domains: z
          .array(z.string())
          .describe("Where new addresses may go, primary first"),
      }),
      title: "List workspace addresses",
      description:
        "List every address in the workspace, personal and shared, with its delivery, owner or team, as someone who manages people or teams sees them.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    () => runTool(() => api.json("/admin/mailboxes"))
  );

  tool({ anyOf: ["admin.people", "admin.teams"] })(
    "create_mailbox",
    {
      outputSchema: toolOutput({ mailboxId: z.string() }),
      title: "Create mailbox",
      description:
        "Create a person's address, or a team address. Delivery inbox gives it its own mailbox (for a team, a shared inbox the team opens together); list copies mail into each team member's own mailbox (team addresses only, with listPosting limiting who may write to it); alias delivers into aliasOf, another mailbox of the same person or team; forward sends mail on to forwardTo, up to five outside addresses, each of which must confirm the email Cloudflare sends it first. catchAll makes an inbox get mail for unknown addresses on its domain (one per domain).",
      inputSchema: createMailboxSchema,
      annotations: adminWrite,
    },
    (input) =>
      runTool(() =>
        api.json("/admin/mailboxes", {
          method: "POST",
          json: input,
        })
      )
  );

  tool("admin.people")(
    "set_primary_mailbox",
    {
      outputSchema: done,
      title: "Set primary personal mailbox",
      inputSchema: z.object({ mailboxId: entityIdSchema }),
      annotations: { ...adminWrite, idempotentHint: true },
    },
    ({ mailboxId }) =>
      runTool(() =>
        api.json(`/admin/mailboxes/${encodeURIComponent(mailboxId)}/primary`, {
          method: "POST",
        })
      )
  );

  tool({ anyOf: ["admin.people", "admin.teams"] })(
    "update_shared_mailbox",
    {
      outputSchema: done,
      title: "Update mailbox address",
      description:
        "Change a team address or a person's address: its display name, its team (team addresses only; its aliases move with it), its delivery (inbox, list, alias with aliasOf, or forward with forwardTo, as in create_mailbox), whether it is its domain's catch-all, and who may write to a mailing list. A primary address stays an inbox.",
      inputSchema: z.object({
        mailboxId: entityIdSchema,
        ...updateMailboxSchema.shape,
      }),
      annotations: { ...adminWrite, idempotentHint: true },
    },
    ({ mailboxId, ...input }) =>
      runTool(() =>
        api.json(`/admin/mailboxes/${encodeURIComponent(mailboxId)}`, {
          method: "PATCH",
          json: input,
        })
      )
  );

  tool({ anyOf: ["admin.people", "admin.teams"] })(
    "delete_mailbox",
    {
      outputSchema: toolOutput({ mailboxId: z.string() }),
      title: "Delete mailbox",
      description:
        "Permanently delete a shared or secondary personal mailbox and its data. A primary personal mailbox must be replaced first.",
      inputSchema: z.object({ mailboxId: entityIdSchema }),
      annotations: {
        ...adminWrite,
        destructiveHint: true,
        idempotentHint: true,
      },
    },
    ({ mailboxId }) =>
      runTool(() =>
        api.json(`/admin/mailboxes/${encodeURIComponent(mailboxId)}`, {
          method: "DELETE",
        })
      )
  );
}
