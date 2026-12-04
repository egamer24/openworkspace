import {
  createDb,
  createId,
  inJsonList,
  addressParts,
} from "@open-workspace/core/module";
import type {
  ModuleEventHandler,
  WorkspaceModule,
} from "@open-workspace/core/module";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { mailboxes } from "../db/schema";
import { erasePersonMail } from "../mail/person-erasure";
import {
  announceAddressChanges,
  deletePersonalAddresses,
} from "./mailbox-routes";

type Hooks = NonNullable<WorkspaceModule["hooks"]>;

/** A person's primary address, the one they sign in with. */
function primaryOf(userId: string) {
  return and(eq(mailboxes.ownerUserId, userId), eq(mailboxes.isPrimary, true));
}

/** A new person gets their personal mailbox at the address they sign in with, in core's batch. */
const personCreating: NonNullable<Hooks["personCreating"]> = (db, person) => {
  const address = addressParts(person.email);

  return [
    db.insert(mailboxes).values({
      id: createId("mbx"),
      localPart: address.localPart,
      domain: address.domain,
      displayName: person.name,
      ownerUserId: person.id,
      isPrimary: true,
      createdByUserId: person.createdByUserId,
      createdAt: person.now,
      updatedAt: person.now,
    }),
  ];
};

/** Announces the personal mailbox an invitation or restore just made. */
const personCreated: NonNullable<Hooks["personCreated"]> = async (
  env,
  userId
) => {
  const [primary] = await createDb(env.DB)
    .select({ id: mailboxes.id })
    .from(mailboxes)
    .where(primaryOf(userId))
    .limit(1);

  if (primary) await announceAddressChanges(env, { created: [primary.id] });
};

/** A person's personal mailbox carries their name. */
const personRenamed: NonNullable<Hooks["personRenamed"]> = (db, person) => [
  db
    .update(mailboxes)
    .set({ displayName: person.name, updatedAt: person.now })
    .where(primaryOf(person.id)),
];

/** Who is on a team is part of its addresses: they are announced. */
const teamsChanged: NonNullable<Hooks["teamsChanged"]> = async (
  env,
  teamIds
) => {
  const rows = await createDb(env.DB)
    .select({ id: mailboxes.id })
    .from(mailboxes)
    .where(inJsonList(mailboxes.teamId, teamIds));

  await announceAddressChanges(env, { updated: rows.map((row) => row.id) });
};

/**
 * A person deleted for good: their mail elsewhere, then their own addresses
 * (aliases first, each with its stored mail and webhook); the addresses
 * they made for others become the actor's.
 */
const personErased: NonNullable<Hooks["personErased"]> = async (
  env,
  userId,
  actorId
) => {
  const db = createDb(env.DB);

  await erasePersonMail(env, userId);

  if ((await deletePersonalAddresses(env, db, userId)) !== "deleted") {
    throw new Error(`An address of ${userId} changed meanwhile; try again`);
  }

  await db
    .update(mailboxes)
    .set({ createdByUserId: actorId })
    .where(eq(mailboxes.createdByUserId, userId));
};

export const addressHooks = {
  personCreating,
  personCreated,
  personRenamed,
  teamsChanged,
  personErased,
} satisfies Hooks;

const userEvent = z.object({ user: z.object({ id: z.string() }) });

/**
 * Someone joined or was changed (their name, their status): their own
 * addresses carry their name and status, so they are announced. Their
 * teams' addresses follow `teamsChanged`, which core runs when their
 * status moves them on or off a team.
 */
const announceTheirAddresses: ModuleEventHandler = async (env, event) => {
  const parsed = userEvent.safeParse(event.data);

  if (!parsed.success) return;

  const own = await createDb(env.DB)
    .select({ id: mailboxes.id })
    .from(mailboxes)
    .where(eq(mailboxes.ownerUserId, parsed.data.user.id));

  await announceAddressChanges(env, { updated: own.map((row) => row.id) });
};

/** Core's events mail follows (`WorkspaceModule.on`). */
export const addressEventHandlers = {
  "user.joined": announceTheirAddresses,
  "user.updated": announceTheirAddresses,
};
