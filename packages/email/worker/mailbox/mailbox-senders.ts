/**
 * Sender safety: blocks, trust, reports, unsubscribes, and taking mail out
 * of Spam back into its conversation.
 */
import { inJsonList } from "@open-workspace/core/module";
import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";

import type { Unsubscription } from "../../shared/mail-feedback";
import type { SenderIntel } from "./model";
import { blocksForLeavingSpam, fileSpam, leaveSpam } from "./placement";
import { emails, senders, unsubscriptions } from "./schema";
import {
  blockFromPattern,
  listBlockedSenders as listBlockedSenderRows,
  senderHistory,
  senderStatuses,
  setSenderBlocked,
  setSenderTrusted as storeSenderTrusted,
} from "./senders";
import { withSpamUndo } from "./spam-undo";
import type { MailboxContext } from "./support";
import { blockPatternPredicate } from "./support";

/**
 * Fills sender intelligence in on view: for a message without any, or
 * replacing the failed result checked at `replacesCheckedAt`.
 */
export function setEmailSenderIntel(
  m: MailboxContext,
  emailId: string,
  intel: SenderIntel,
  replacesCheckedAt: number | null = null
) {
  const current =
    replacesCheckedAt === null
      ? isNull(emails.senderIntelJson)
      : sql`json_extract(${emails.senderIntelJson}, '$.checkedAt') = ${replacesCheckedAt}`;

  return (
    m.db
      .update(emails)
      .set({ senderIntelJson: intel })
      .where(
        and(eq(emails.id, emailId), eq(emails.direction, "incoming"), current)
      )
      .returning({ id: emails.id })
      .all().length > 0
  );
}

/** Inbound/outbound counters for the given addresses (lowercased keys). */
export function getSenderHistory(m: MailboxContext, addresses: string[]) {
  return Object.fromEntries(senderHistory(m.db, addresses));
}

/** Block, trust and report state for senders, and unsubscribe records for lists. */
export function getMessageSafetyContext(
  m: MailboxContext,
  addresses: string[],
  listKeys: string[]
) {
  const rows = m.db
    .select()
    .from(unsubscriptions)
    .where(inJsonList(unsubscriptions.listKey, listKeys))
    .all();

  return {
    senders: Object.fromEntries(senderStatuses(m.db, addresses)),
    unsubscriptions: Object.fromEntries(
      rows.map((row) => [
        row.listKey,
        {
          listKey: row.listKey,
          method: row.method,
          status: row.status,
          target: row.target,
          at: row.createdAt.getTime(),
        },
      ])
    ),
  };
}

export function recordUnsubscription(
  m: MailboxContext,
  input: {
    listKey: string;
    emailId: string;
    method: Unsubscription["method"];
    status: Unsubscription["status"];
    target: string | null;
    detail: string | null;
    userId: string;
  }
) {
  const createdAt = new Date();
  const values = { ...input, createdAt };
  m.db
    .insert(unsubscriptions)
    .values(values)
    .onConflictDoUpdate({ target: unsubscriptions.listKey, set: values })
    .run();
  void m.announce({ inboxChanged: false });

  return {
    listKey: input.listKey,
    method: input.method,
    status: input.status,
    target: input.target,
    at: createdAt.getTime(),
  };
}

/**
 * Moves the received mail the pattern blocks (its From or envelope sender,
 * as `senderBlockFor` decides) to Spam, without the rest of its
 * conversations (`fileSpam`). Where it went, for each conversation.
 */
function moveSenderConversationsToSpam(m: MailboxContext, pattern: string) {
  const from = blockPatternPredicate(
    sql`lower(json_extract(${emails.fromJson}, '$[0].address'))`,
    pattern
  );

  const envelope = blockPatternPredicate(
    sql`lower(trim(${emails.envelopeFrom}))`,
    pattern
  );

  const matching = m.db
    .select({ id: emails.id })
    .from(emails)
    .where(and(eq(emails.direction, "incoming"), or(from, envelope)))
    .all()
    .map((row) => row.id);

  const { places } = fileSpam(m, { emailIds: matching }, null);

  if (places.length) m.scheduleRetention();

  return places;
}

export function blockSender(
  m: MailboxContext,
  pattern: string,
  moveExisting: boolean
) {
  const places = m.db.transaction(() => {
    setSenderBlocked(m.db, pattern, Date.now());

    return moveExisting ? moveSenderConversationsToSpam(m, pattern) : [];
  });

  m.forgetParticipants();
  void m.announce({ inboxChanged: places.length > 0 });

  return { block: blockFromPattern(pattern, Date.now(), false), places };
}

/** For a workspace-wide block: existing mail goes to Spam; the block itself lives in D1. */
export function moveSenderToSpam(m: MailboxContext, pattern: string) {
  const moved = moveSenderConversationsToSpam(m, pattern).length;

  if (moved) {
    m.forgetParticipants();
    void m.announce();
  }

  return moved;
}

export function unblockSender(m: MailboxContext, pattern: string) {
  const unblocked = m.db
    .update(senders)
    .set({ blockedAt: null })
    .where(and(eq(senders.address, pattern), isNotNull(senders.blockedAt)))
    .returning({ address: senders.address })
    .get();

  m.forgetParticipants();
  void m.announce({ inboxChanged: false });

  return Boolean(unblocked);
}

export function listBlockedSenders(m: MailboxContext) {
  return listBlockedSenderRows(m.db);
}

export function setSenderTrusted(
  m: MailboxContext,
  address: string,
  trusted: boolean
) {
  storeSenderTrusted(m.db, address, trusted, Date.now());
  void m.announce({ inboxChanged: false });

  return true;
}

/**
 * Report spam, of messages or of conversations' received mail: labels it,
 * records feedback for the classifier, and moves it to Spam with the
 * senders' other mail in the thread, without the rest of it (`fileSpam`).
 * Null when the requested message is missing or outgoing.
 */
export async function reportSpam(
  m: MailboxContext,
  input: ({ emailId: string } | { conversationIds: string[] }) & {
    userId: string;
  }
) {
  const { userId } = input;

  let outcome;

  if ("emailId" in input) {
    const email = m.db
      .select({ conversationId: emails.conversationId })
      .from(emails)
      .where(
        and(eq(emails.id, input.emailId), eq(emails.direction, "incoming"))
      )
      .get();

    if (!email) return null;
    outcome = await withSpamUndo(m, userId, [email.conversationId], () =>
      fileSpam(m, { emailIds: [input.emailId] }, userId)
    );
  } else {
    outcome = {
      ...m.db.transaction(() => fileSpam(m, input, userId)),
      undoId: null,
    };
  }

  const { places, verdicts, undoId } = outcome;

  if (places.length) {
    m.forgetParticipants();
    void m.announce();
    m.scheduleRetention();
  }

  return { places, verdicts, undoId };
}

/**
 * "Not spam", of messages or of the conversations they are in: those
 * conversations still in Spam go back to the Inbox as `leaveSpam` takes
 * them, each sender trusted unless the mail is blocked. Null when none
 * was in Spam.
 */
export async function markNotSpam(
  m: MailboxContext,
  input: (
    | { emailIds: readonly string[] }
    | { conversationIds: readonly string[] }
  ) & { userId: string; trustSenders: boolean }
) {
  const { userId, trustSenders, ...scope } = input;

  // Re-read inside the transaction: messages may move while fetching workspace blocks.
  const conversationIds = () =>
    "conversationIds" in scope
      ? scope.conversationIds
      : m.db
          .selectDistinct({ id: emails.conversationId })
          .from(emails)
          .where(inJsonList(emails.id, [...scope.emailIds]))
          .all()
          .map((row) => row.id);

  const workspaceBlocks = await blocksForLeavingSpam(m, [
    { conversationIds: conversationIds(), mailboxState: "active" },
  ]);

  const outcome = m.db.transaction(() =>
    leaveSpam(
      m,
      conversationIds(),
      { mailboxState: "active" },
      { userId, trustSenders, workspaceBlocks }
    )
  );

  if (!outcome.places.length) return null;
  m.forgetParticipants();
  void m.announce();

  return outcome;
}
