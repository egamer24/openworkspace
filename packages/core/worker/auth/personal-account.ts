import { sql } from "drizzle-orm";

import type { WorkspacePermission } from "../../shared/workspace";
import type { Database } from "../db/client";
import { passkeyCredentials, teams, users } from "../db/schema";
import { normalizeAddress } from "../lib/ids";
import { moduleHookStatements } from "../modules";

export type PersonalAccountInput = {
  userId: string;
  name: string;
  email: string;
  role: "admin" | "member";
  status: "invited" | "active" | "disabled";
  /** What a member may manage; none when left out. */
  permissions?: WorkspacePermission[];
  createdByUserId: string;
  now: Date;
};

/**
 * The user row, and the modules' statements for a new person
 * (`personCreating`, e.g. mail's personal mailbox); the caller has checked
 * `domainAllowed(email)`.
 */
export function personalAccountRecords(
  db: Database,
  input: PersonalAccountInput
) {
  const user = {
    id: input.userId,
    name: input.name,
    email: normalizeAddress(input.email),
    role: input.role,
    status: input.status,
    permissions: input.permissions ?? [],
    createdAt: input.now,
    updatedAt: input.now,
  };

  return {
    user,
    modules: moduleHookStatements("personCreating", db, {
      id: user.id,
      name: user.name,
      email: user.email,
      createdByUserId: input.createdByUserId,
      now: input.now,
    }),
  };
}

/**
 * Creates the first administrator, what the modules keep for them
 * (`personCreating`) and the Everyone team, in one D1 batch. The user row goes in only while there are
 * no users at all, in the same statement; everything after it references
 * that row, so when another setup won the race the batch fails as a whole
 * and nothing is left behind. Throws `FirstAccountTakenError` then.
 */
export async function provisionBootstrapAccount(
  db: Database,
  input: PersonalAccountInput & {
    credential?: typeof passkeyCredentials.$inferInsert;
  }
) {
  const account = personalAccountRecords(db, input);
  const { user } = account;

  const firstUser = db
    .insert(users)
    .select(sql`
    SELECT ${user.id}, ${user.name}, ${user.email}, NULL, ${user.role}, ${user.status}, '[]',
      ${user.createdAt.getTime()}, ${user.updatedAt.getTime()}
    WHERE NOT EXISTS (SELECT 1 FROM ${users})
  `)
    .returning({ id: users.id });

  const rest = [
    ...account.modules,
    // Everyone active belongs to this team; it feeds an all@ list and SSO groups.
    db
      .insert(teams)
      .values({
        id: "team_everyone",
        name: "Everyone",
        slug: "everyone",
        description: "Everyone active in the workspace",
        everyone: true,
        createdByUserId: input.userId,
        createdAt: input.now,
        updatedAt: input.now,
      })
      .onConflictDoNothing(),
    ...(input.credential
      ? [db.insert(passkeyCredentials).values(input.credential)]
      : []),
  ] as const;

  let inserted: { id: string }[];

  try {
    [inserted] = await db.batch([firstUser, ...rest]);
  } catch (error) {
    // The rows after the user reference it: without it, the batch fails.
    const [existing] = await db.select({ id: users.id }).from(users).limit(1);

    if (existing) throw new FirstAccountTakenError();
    throw error;
  }

  if (inserted.length !== 1) throw new FirstAccountTakenError();

  return account;
}

/** Someone else became the first administrator first. */
export class FirstAccountTakenError extends Error {
  constructor() {
    super("Account is already set up");
  }
}
