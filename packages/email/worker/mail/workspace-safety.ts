import { configuredMailDomains, createDb } from "@open-workspace/core/module";
import { and, countDistinct, desc, eq, ne, or, sql } from "drizzle-orm";

import { blockPatternsFor } from "../../shared/mail-feedback";
import type { FeedbackLabel } from "../../shared/mail-feedback";
import { blockedSenders, senderReports } from "../db/schema";
import type { SpamVerdict } from "../mailbox/placement";
import { mailboxBlockFor, senderBlockFor } from "../mailbox/senders";
import type { MessageSenders } from "../mailbox/senders";
import type { MailboxDatabase } from "../mailbox/support";
import { isolateCache, WORKSPACE_CACHE_TTL_MS } from "./isolate-cache";

const MAX_WORKSPACE_BLOCKS = 5000;

/** Workspace-wide block patterns with the time each was added. */
export async function workspaceBlockPatterns(binding: D1Database) {
  const rows = await createDb(binding)
    .select({
      pattern: blockedSenders.pattern,
      createdAt: blockedSenders.createdAt,
    })
    .from(blockedSenders)
    .orderBy(desc(blockedSenders.createdAt))
    .limit(MAX_WORKSPACE_BLOCKS);

  return new Map(rows.map((row) => [row.pattern, row.createdAt.getTime()]));
}

/**
 * The one sender screen for arriving mail: the block holding it back when
 * its From or envelope sender is blocked for the workspace or, given the
 * mailbox's storage, for that mailbox; null when none. The workspace's
 * blocks are read fresh, and when they can't be read this throws: the
 * delivery is tried again later, never delivered unscreened.
 */
export async function screenSender(
  binding: D1Database,
  sender: MessageSenders,
  mailbox?: MailboxDatabase
) {
  if (!sender.from?.includes("@") && !sender.envelopeFrom?.includes("@")) {
    return null;
  }

  return senderBlockFor(
    sender,
    await workspaceBlockPatterns(binding),
    (address) => (mailbox ? mailboxBlockFor(mailbox, address) : null)
  );
}

/**
 * The workspace's blocks, read fresh, for what moving mail out of Spam
 * says about its senders (`leaveSpam`); null when they can't be read, and
 * then it says nothing rather than fail the move.
 */
export function workspaceBlocksForVerdicts(binding: D1Database) {
  return workspaceBlockPatterns(binding).catch((error) => {
    console.error("Could not read workspace blocks", error);

    return null;
  });
}

const blockPatternCache = isolateCache(
  WORKSPACE_CACHE_TTL_MS,
  workspaceBlockPatterns
);

/**
 * `workspaceBlockPatterns` reused for up to a minute in this isolate, for
 * showing mail. Changes made through this isolate drop it at once (see
 * `forgetWorkspaceBlockPatterns`); others show within the minute. Delivery
 * and blocking decisions read it fresh.
 */
export function cachedWorkspaceBlockPatterns(binding: D1Database) {
  return blockPatternCache.get(binding);
}

/** Whether an address's or block pattern's domain is one of the workspace's own mail domains, or overlaps one. */
export function blocksOwnMailDomain(pattern: string) {
  const domain = pattern.slice(pattern.lastIndexOf("@") + 1);

  return configuredMailDomains().some(
    (name) =>
      domain === name ||
      domain.endsWith(`.${name}`) ||
      name.endsWith(`.${domain}`)
  );
}

/**
 * Whether the mailbox at `ownAddress` may not block `pattern`: its own
 * address or a domain over it, or a domain of the workspace (or over one),
 * since the workspace's own mail would go to Spam with it. One colleague's
 * address can still be blocked. The mailbox's screen and its restore both
 * ask this.
 */
export function mailboxBlockRefused(ownAddress: string, pattern: string) {
  return (
    blockPatternsFor(ownAddress).includes(pattern) ||
    (pattern.startsWith("@") && blocksOwnMailDomain(pattern))
  );
}

export function forgetWorkspaceBlockPatterns() {
  blockPatternCache.clear();
}

function addressDomain(address: string) {
  return address.slice(address.lastIndexOf("@") + 1);
}

/** Shares a spam or not-spam verdict with the rest of the workspace. */
export async function recordWorkspaceFeedback(
  binding: D1Database,
  input: {
    mailboxId: string;
    emailId: string;
    address: string;
    label: FeedbackLabel;
  },
  keepPrevious = false
) {
  const address = input.address.toLocaleLowerCase();

  if (!address.includes("@")) return;
  const db = createDb(binding);

  const row = {
    mailboxId: input.mailboxId,
    emailId: input.emailId,
    address,
    domain: addressDomain(address),
    label: input.label,
    createdAt: new Date(),
  };

  // A new stance replaces the opposite one this mailbox gave the sender before.
  const opposite =
    input.label === "not_spam"
      ? ne(senderReports.label, "not_spam")
      : eq(senderReports.label, "not_spam");

  const displaced = db
    .delete(senderReports)
    .where(
      and(
        eq(senderReports.mailboxId, input.mailboxId),
        eq(senderReports.address, address),
        or(opposite, eq(senderReports.emailId, input.emailId))
      )
    );

  const insert = db.insert(senderReports).values(row);

  if (!keepPrevious) {
    await db.batch([displaced, insert]);

    return;
  }

  const [previous] = await db.batch([
    displaced.returning({
      emailId: senderReports.emailId,
      label: senderReports.label,
      createdAt: senderReports.createdAt,
    }),
    insert,
  ]);

  return {
    address,
    emailId: row.emailId,
    at: row.createdAt.getTime(),
    previous: previous.map(({ emailId, label, createdAt }) => ({
      emailId,
      label,
      at: createdAt.getTime(),
    })),
  };
}

export type WorkspaceVerdictUndo = NonNullable<
  Awaited<ReturnType<typeof recordWorkspaceFeedback>>
>;

/** Replay only rows displaced by this verdict, and only while that verdict is current. */
export async function undoWorkspaceFeedback(
  binding: D1Database,
  mailboxId: string,
  changes: WorkspaceVerdictUndo[]
) {
  if (!changes.length) return;
  await binding.batch(
    changes.flatMap((change) => [
      binding
        .prepare(
          "delete from sender_reports where mailbox_id = ? and email_id = ? and created_at = ?"
        )
        .bind(mailboxId, change.emailId, change.at),
      binding
        .prepare(`insert into sender_reports (mailbox_id, email_id, address, domain, label, created_at)
        select ?, json_extract(value, '$.emailId'), ?, ?, json_extract(value, '$.label'), json_extract(value, '$.at')
        from json_each(?) where changes() > 0 on conflict do nothing`)
        .bind(
          mailboxId,
          change.address,
          addressDomain(change.address),
          JSON.stringify(change.previous)
        ),
    ])
  );
}

/**
 * Shares what a person said about senders in one mailbox (Report spam, Not
 * spam, or a move into or out of Spam) with the workspace. A failure is
 * logged: the mailbox already learned it.
 */
export async function shareSpamVerdicts(
  binding: D1Database,
  mailboxId: string,
  verdicts: readonly SpamVerdict[],
  keepPrevious = false
) {
  const changes = await Promise.all(
    verdicts.map((verdict) =>
      recordWorkspaceFeedback(
        binding,
        { mailboxId, ...verdict },
        keepPrevious
      ).catch((error) => {
        console.error(
          `Could not share the ${verdict.label} verdict for ${verdict.emailId}`,
          error
        );

        return undefined;
      })
    )
  );

  return changes.filter((change) => change !== undefined);
}

/** Verdicts other mailboxes in the workspace gave this sender and its domain. */
export async function workspaceFeedbackSummary(
  binding: D1Database,
  mailboxId: string,
  address: string
) {
  const value = address.toLocaleLowerCase();

  const db = createDb(binding);
  const { label, address: sender, mailboxId: reporter } = senderReports;

  const [[counts], [distinct]] = await db.batch([
    db
      .select({
        spamReports: sql<number>`count(*) filter (where ${label} = 'spam' and ${sender} = ${value})`,
        notSpam: sql<number>`count(*) filter (where ${label} = 'not_spam' and ${sender} = ${value})`,
        domainReports: sql<number>`count(*) filter (where ${label} = 'spam' and ${sender} <> ${value})`,
      })
      .from(senderReports)
      .where(
        and(
          eq(senderReports.domain, addressDomain(value)),
          ne(reporter, mailboxId)
        )
      ),
    db
      .select({ mailboxes: countDistinct(reporter) })
      .from(senderReports)
      .where(
        and(eq(sender, value), ne(label, "not_spam"), ne(reporter, mailboxId))
      ),
  ]);

  return { ...counts, reportingMailboxes: distinct.mailboxes };
}

export type WorkspaceFeedbackSummary = Awaited<
  ReturnType<typeof workspaceFeedbackSummary>
>;
