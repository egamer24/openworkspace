import {
  createDb,
  addressParts,
  normalizeAddress,
} from "@open-workspace/core/module";
import type { Database, ModuleBackup } from "@open-workspace/core/module";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";

import {
  listPostingPolicies,
  mailboxDeliveries,
  MAX_FORWARD_DESTINATIONS,
} from "../../shared/addresses";
import { createMailboxAddress } from "../admin/mailbox-routes";
import { mailboxAddressSql } from "../db/mailboxes";
import { mailboxes } from "../db/schema";

const id = z.string().min(1).max(100);

/** Mail's part of core.json: every address, as `exportAddresses` writes it. */
const addressesSchema = z.array(
  z.object({
    id,
    address: z.string().min(3).max(320),
    displayName: z.string().min(1).max(500),
    ownerUserId: id.nullable(),
    teamId: id.nullable(),
    delivery: z.enum(mailboxDeliveries),
    aliasOf: id.nullable(),
    forwardTo: z
      .array(z.string().max(320))
      .max(MAX_FORWARD_DESTINATIONS)
      .nullable(),
    catchAll: z.boolean(),
    listPosting: z.enum(listPostingPolicies),
    isPrimary: z.boolean(),
  })
);

type BackedUpAddress = z.infer<typeof addressesSchema>[number];

function exportAddresses(db: Database) {
  return db
    .select({
      id: mailboxes.id,
      address: mailboxAddressSql,
      displayName: mailboxes.displayName,
      ownerUserId: mailboxes.ownerUserId,
      teamId: mailboxes.teamId,
      delivery: mailboxes.delivery,
      aliasOf: mailboxes.aliasOf,
      forwardTo: mailboxes.forwardTo,
      catchAll: mailboxes.catchAll,
      listPosting: mailboxes.listPosting,
      isPrimary: mailboxes.isPrimary,
    })
    .from(mailboxes)
    .orderBy(asc(mailboxes.id));
}

/**
 * The addresses back, after core's people and teams: a restored person's
 * primary address came back with them (`personCreating`) and gets its name
 * and catch-all; the others go through `createMailboxAddress` (the
 * workspace's domains, one inbox catch-all a domain, forwards outside only,
 * aliases of the same owner), with new ids, so nothing finds what it kept
 * for a deleted address under the restored one (the mailbox's Durable
 * Object, say). One that exists at its address is left as it is.
 */
const restoreAddresses: NonNullable<
  ModuleBackup["workspace"]
>["restore"] = async (c, data, context) => {
  const parsed = addressesSchema.safeParse(data);

  if (!parsed.success) {
    context.skip("addresses: the backup's are unreadable");

    return { restored: { addresses: 0 }, resourceIds: new Map() };
  }

  const { env } = c;
  const db = createDb(env.DB);
  const actorUserId = c.get("user").id;

  const existing = await db
    .select({
      id: mailboxes.id,
      address: mailboxAddressSql,
      domain: mailboxes.domain,
      catchAll: mailboxes.catchAll,
    })
    .from(mailboxes);

  const existingByAddress = new Map(existing.map((row) => [row.address, row]));

  // A domain that has a catch-all here keeps it: the restored one comes
  // back as an ordinary address.
  const catchAllDomains = new Set(
    existing.filter((row) => row.catchAll).map((row) => row.domain)
  );

  /** Each backed-up address's id here: restored now, or already at its address. */
  const ids = new Map<string, string>();
  let restored = 0;

  for (const address of parsed.data) {
    const here = existingByAddress.get(normalizeAddress(address.address));

    if (here) ids.set(address.id, here.id);
  }

  // A restored person's primary address is the one personCreating made.
  for (const address of parsed.data) {
    if (!address.isPrimary || !address.ownerUserId) continue;
    const owner = context.personId(address.ownerUserId);

    if (!context.restoredPeople.has(owner)) continue;
    const { domain } = addressParts(address.address);
    const catchAll = address.catchAll && !catchAllDomains.has(domain);

    // oxlint-disable-next-line eslint/no-await-in-loop -- one person at a time, as core restored them
    const [primary] = await db
      .update(mailboxes)
      .set({ displayName: address.displayName, catchAll })
      .where(
        and(eq(mailboxes.ownerUserId, owner), eq(mailboxes.isPrimary, true))
      )
      .returning({ id: mailboxes.id });

    if (primary) ids.set(address.id, primary.id);

    if (catchAll) catchAllDomains.add(domain);
  }

  // Aliases last, after what they deliver into.
  // A person's primary first, so the first inbox made for someone without
  // one (the sign-in it becomes) is the one they had; aliases last.
  const order = (address: BackedUpAddress) =>
    address.delivery === "alias" ? 2 : address.isPrimary ? 0 : 1;

  const candidates = parsed.data
    .map((address) => ({
      ...address,
      ownerUserId: address.ownerUserId && context.personId(address.ownerUserId),
    }))
    .filter(
      (address) =>
        !ids.has(address.id) &&
        (address.ownerUserId
          ? context.may.people && context.userIds.has(address.ownerUserId)
          : context.may.teams && context.teamIds.has(address.teamId ?? ""))
    )
    .toSorted((a, b) => order(a) - order(b));

  for (const { id: backupId, address, aliasOf, ...mailbox } of candidates) {
    const { domain } = addressParts(address);
    const catchAll = mailbox.catchAll && !catchAllDomains.has(domain);

    // oxlint-disable-next-line eslint/no-await-in-loop -- in order: an alias after what it delivers into
    const created = await createMailboxAddress(
      env,
      db,
      {
        address,
        displayName: mailbox.displayName,
        ownerUserId: mailbox.ownerUserId,
        teamId: mailbox.ownerUserId ? null : mailbox.teamId,
        delivery: mailbox.delivery,
        listPosting: mailbox.listPosting,
        // What it delivers into: restored alongside it, or already here.
        aliasOf: aliasOf ? (ids.get(aliasOf) ?? null) : null,
        forwardTo: mailbox.forwardTo,
        catchAll,
      },
      actorUserId
    );

    if ("refusal" in created) {
      context.skip(`address ${address}: ${created.refusal}`);
      continue;
    }

    ids.set(backupId, created.mailboxId);
    restored += 1;

    if (catchAll) catchAllDomains.add(domain);
  }

  return { restored: { addresses: restored }, resourceIds: ids };
};

/** Mail's part of core.json (`ModuleBackup.workspace`): its addresses. */
export const addressBackup: NonNullable<ModuleBackup["workspace"]> = {
  export: exportAddresses,
  restore: restoreAddresses,
};
