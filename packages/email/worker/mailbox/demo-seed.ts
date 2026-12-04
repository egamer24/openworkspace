import { createDb, primaryDomain } from "@open-workspace/core/module";
import { teamMembers } from "@open-workspace/core/schema";
import { and, eq, inArray } from "drizzle-orm";

import { SEND_MAIL } from "../../shared/permissions";
import { mailboxes } from "../db/schema";
import {
  demoMailboxConversationState,
  demoMailboxEmails,
  demoMailboxObjects,
  demoMailboxFolders,
  demoMailboxEmailIds,
  demoMailboxSenders,
} from "./demo";
import { mailboxStub } from "./index";

async function seedDemoMailbox(env: Env, mailboxId: string) {
  const mailbox = mailboxStub(env, mailboxId);
  const senders = demoMailboxSenders(mailboxId);
  await mailbox.seedMailbox(
    demoMailboxFolders(mailboxId),
    demoMailboxEmails(mailboxId),
    demoMailboxConversationState(mailboxId),
    senders
  );
  await mailbox.resetDemoSafetyState({
    emailIds: demoMailboxEmailIds(mailboxId),
    blockedPatterns: senders.flatMap((sender) =>
      "blockedAt" in sender && sender.blockedAt
        ? [{ pattern: sender.address, at: sender.blockedAt.getTime() }]
        : []
    ),
  });
}

const day = 24 * 60 * 60 * 1000;

/**
 * The demo's addresses on the stack's primary domain, for the people and
 * teams core's demo seed adds, and sending for the support team's active
 * members. Only the first time: what someone changes afterwards stays.
 */
async function seedDemoAddresses(env: Env) {
  const db = createDb(env.DB);

  const [existing] = await db
    .select({ id: mailboxes.id })
    .from(mailboxes)
    .where(eq(mailboxes.id, "mbx_demo_support"))
    .limit(1);

  if (existing) return;
  const domain = primaryDomain();
  const now = Date.now();

  const address = (
    id: string,
    localPart: string,
    displayName: string,
    owner: { ownerUserId: string } | { teamId: string },
    ageDays: number,
    delivery: "inbox" | "list" = "inbox"
  ) => ({
    id,
    localPart,
    domain,
    displayName,
    ownerUserId: "ownerUserId" in owner ? owner.ownerUserId : null,
    teamId: "teamId" in owner ? owner.teamId : null,
    delivery,
    isPrimary: "ownerUserId" in owner,
    createdByUserId: "usr_demo_admin",
    createdAt: new Date(now - ageDays * day),
    updatedAt: new Date(now),
  });

  await db.batch([
    db
      .insert(mailboxes)
      .values([
        address(
          "mbx_demo_personal",
          "sam",
          "Sam Brooks",
          { ownerUserId: "usr_demo_admin" },
          10
        ),
        address(
          "mbx_demo_maya",
          "maya",
          "Maya Chen",
          { ownerUserId: "usr_demo_member" },
          7
        ),
        address(
          "mbx_demo_alex",
          "alex",
          "Alex Rivera",
          { ownerUserId: "usr_demo_invited" },
          1
        ),
        address(
          "mbx_demo_support",
          "support",
          "Customer care",
          { teamId: "team_demo_support" },
          8
        ),
        address(
          "mbx_demo_all",
          "all",
          "Everyone",
          { teamId: "team_everyone" },
          10,
          "list"
        ),
      ])
      .onConflictDoNothing(),
    db
      .update(teamMembers)
      .set({ permissions: [SEND_MAIL] })
      .where(
        and(
          eq(teamMembers.teamId, "team_demo_support"),
          inArray(teamMembers.userId, ["usr_demo_admin", "usr_demo_member"])
        )
      ),
  ]);
}

/** Seeds the demo's addresses and the demo administrator's mailboxes. */
export async function seedEmailDemo(env: Env) {
  await seedDemoAddresses(env);
  await Promise.all(
    // Rows only reference the R2 keys, so objects and rows seed concurrently.
    ["mbx_demo_personal", "mbx_demo_support"].flatMap((mailboxId) => [
      ...demoMailboxObjects(mailboxId).map((object) =>
        env.MAIL_STORAGE.put(object.key, object.body, {
          httpMetadata: { contentType: object.contentType },
          customMetadata:
            "customMetadata" in object ? object.customMetadata : undefined,
        })
      ),
      seedDemoMailbox(env, mailboxId),
    ])
  );
}
