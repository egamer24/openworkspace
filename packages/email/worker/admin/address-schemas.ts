import { emailSchema } from "@open-workspace/core/module";
import { z } from "zod";

import {
  listPostingPolicies,
  mailboxDeliveries,
  MAX_FORWARD_DESTINATIONS,
} from "../../shared/addresses";

/** A forward's outside addresses: distinct, lowercase, at most five. */
const forwardToSchema = z
  .array(emailSchema)
  .min(1)
  .max(MAX_FORWARD_DESTINATIONS)
  .transform((values) => [
    ...new Set(values.map((value) => value.toLowerCase())),
  ]);

/**
 * How an address delivers. An alias names the mailbox it delivers into, a
 * forward its outside addresses; only an inbox can be its domain's catch-all.
 * Checked against the stored rows in mailbox-routes.ts.
 */
const deliveryFields = {
  aliasOf: z.string().min(1).nullable().optional(),
  forwardTo: forwardToSchema.nullable().optional(),
  catchAll: z.boolean().optional(),
};

/** A mailbox belongs to one person, or is shared by the members of one team. */
export const createMailboxSchema = z
  .object({
    address: emailSchema,
    displayName: z.string().trim().min(2).max(80),
    ownerUserId: z.string().min(1).nullable(),
    teamId: z.string().min(1).nullable(),
    delivery: z.enum(mailboxDeliveries).default("inbox"),
    listPosting: z.enum(listPostingPolicies).default("workspace"),
    ...deliveryFields,
  })
  .refine((input) => Boolean(input.ownerUserId) !== Boolean(input.teamId), {
    message: "Choose either an owner or a team",
    path: ["teamId"],
  })
  .refine((input) => input.delivery !== "list" || Boolean(input.teamId), {
    message: "Only a team address can be a mailing list",
    path: ["delivery"],
  });

/** A change to an address: what it leaves out stays as it is. */
export const updateMailboxSchema = z.object({
  displayName: z.string().trim().min(2).max(80).optional(),
  /** Team mailboxes only: the team. */
  teamId: z.string().min(1).optional(),
  delivery: z.enum(mailboxDeliveries).optional(),
  listPosting: z.enum(listPostingPolicies).optional(),
  ...deliveryFields,
});
