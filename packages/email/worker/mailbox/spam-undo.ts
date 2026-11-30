import { isDeepStrictEqual } from "node:util";

import { createId, inJsonList } from "@open-workspace/core/module";
import { required } from "@open-workspace/core/shared";
import { and, eq, gte, isNotNull, lte, min, sql } from "drizzle-orm";

import {
  shareSpamVerdicts,
  undoWorkspaceFeedback,
} from "../mail/workspace-safety";
import type { WorkspaceVerdictUndo } from "../mail/workspace-safety";
import type { SpamVerdict } from "./placement";
import {
  emails,
  senderFeedback,
  senders as sendersTable,
  spamUndoReceipts,
} from "./schema";
import {
  threads,
  filingMessages,
  canRestoreFiling,
  restoreFiling,
} from "./spam-undo-filing";
import type { SpamFiling } from "./spam-undo-filing";
import type { MailboxContext } from "./support";

const LIFETIME_MS = 60_000;

export function nextSpamUndoExpiry(m: MailboxContext) {
  const [next] = m.db
    .select({ at: min(spamUndoReceipts.expiresAt) })
    .from(spamUndoReceipts)
    .all();

  return next?.at?.getTime() ?? null;
}

export function expireSpamUndo(m: MailboxContext, now: number) {
  m.db
    .delete(spamUndoReceipts)
    .where(lte(spamUndoReceipts.expiresAt, new Date(now)))
    .run();
}

function timestamp(at: number | null) {
  return at === null ? null : new Date(at);
}

type Sender = {
  address: string;
  trusted_at: number | null;
  reported_at: number | null;
  blocked_at: number | null;
  feedback: string | null;
};

/**
 * Each address's sender state, a row even for one never seen (raw SQL:
 * `json_each` is the row source the senders table is left-joined to).
 */
function senders(m: MailboxContext, addresses: string[]) {
  return m.state.storage.sql
    .exec<Sender>(
      `select j.value as address, s.trusted_at, s.reported_at, s.blocked_at,
    (select id from sender_feedback where address = j.value order by created_at desc, rowid desc limit 1) as feedback
    from json_each(?) j left join senders s on s.address = j.value order by j.value`,
      JSON.stringify(addresses)
    )
    .toArray();
}

export type SpamUndoReceipt = SpamFiling & {
  sendersBefore: Sender[];
  sendersAfter: Sender[];
  workspace: WorkspaceVerdictUndo[];
};

/** Capture only filing and feedback, without copying message bodies or unrelated mailbox state. */
export async function withSpamUndo<
  T extends {
    emailIds?: readonly string[];
    verdicts: SpamVerdict[];
    places: { from: string; conversationId: string }[];
  },
>(
  m: MailboxContext,
  userId: string,
  ids: string[],
  move: (beforeMerge: (target: string) => void) => T
) {
  const capture = m.db.transaction(() => {
    const messages = filingMessages(m, ids);

    const fromAddress = sql<string>`lower(json_extract(${emails.fromJson}, '$[0].address'))`;

    const addresses = m.db
      .selectDistinct({ address: fromAddress })
      .from(emails)
      .where(
        and(
          eq(emails.direction, "incoming"),
          inJsonList(emails.conversationId, ids),
          isNotNull(fromAddress)
        )
      )
      .all();

    const sendersBefore = senders(
      m,
      addresses.map((row) => row.address)
    );

    const before = new Map(threads(m, ids).map((t) => [t.id, t]));

    const result = move((target) => {
      if (!before.has(target)) {
        for (const thread of threads(m, [target])) {
          before.set(thread.id, thread);
        }
      }
    });

    if (!result.places.length) return { result, receipt: null };

    const threadIds = [
      ...new Set(result.places.flatMap((p) => [p.from, p.conversationId])),
    ];

    const threadsBefore = threadIds.flatMap((id) => before.get(id) ?? []);
    const sources = new Set(result.places.map((place) => place.from));
    const judged = new Set(result.verdicts.map((v) => v.address.toLowerCase()));

    // A message-menu report only owns that sender's mail in the thread.
    const selected = result.emailIds ? new Set(result.emailIds) : null;

    const receipt: SpamUndoReceipt = {
      messages: messages.filter(
        (msg) =>
          sources.has(msg.conversation_id) &&
          (!selected || selected.has(msg.id))
      ),
      threadsBefore,
      threadIds,
      threadsAfter: threads(m, threadIds),
      sendersBefore: sendersBefore.filter((s) => judged.has(s.address)),
      sendersAfter: senders(m, [...judged]),
      workspace: [],
    };

    return { result, receipt };
  });

  const { result: placed, receipt: saved } = capture;

  if (!saved) return { ...placed, undoId: null };
  const id = createId("undo");
  const expiresAt = Date.now() + LIFETIME_MS;

  saved.workspace = await shareSpamVerdicts(
    m.env.DB,
    required(m.state.id.name, "named mailbox"),
    placed.verdicts,
    true
  );
  m.db
    .insert(spamUndoReceipts)
    .values({ id, userId, receipt: saved, expiresAt: new Date(expiresAt) })
    .run();
  await m.scheduleAlarm(expiresAt);

  return { ...placed, undoId: id };
}

export async function undoSpam(m: MailboxContext, userId: string, id: string) {
  const [stored] = m.db
    .select({ receipt: spamUndoReceipts.receipt })
    .from(spamUndoReceipts)
    .where(
      and(
        eq(spamUndoReceipts.id, id),
        eq(spamUndoReceipts.userId, userId),
        // The alarm may not have deleted an expired one yet.
        gte(spamUndoReceipts.expiresAt, new Date())
      )
    )
    .all();

  if (!stored) return false;
  const { receipt } = stored;

  // A teammate's newer filing, report or trust change takes precedence.
  const restorable = () =>
    canRestoreFiling(m, receipt) &&
    isDeepStrictEqual(
      senders(
        m,
        receipt.sendersAfter.map((row) => row.address)
      ),
      receipt.sendersAfter
    );

  if (!restorable()) return false;

  await undoWorkspaceFeedback(
    m.env.DB,
    required(m.state.id.name, "named mailbox"),
    receipt.workspace
  );

  // Checked again after the wait: another undo of it, or a teammate's
  // change, may have come first.
  const undone = m.db.transaction(() => {
    const claimed = m.db
      .delete(spamUndoReceipts)
      .where(eq(spamUndoReceipts.id, id))
      .returning({ id: spamUndoReceipts.id })
      .all();

    if (!claimed.length || !restorable()) return false;

    restoreFiling(m, receipt);

    for (const sender of receipt.sendersAfter) {
      if (sender.feedback) {
        m.db
          .delete(senderFeedback)
          .where(eq(senderFeedback.id, sender.feedback))
          .run();
      }
    }

    for (const sender of receipt.sendersBefore) {
      m.db
        .update(sendersTable)
        .set({
          trustedAt: timestamp(sender.trusted_at),
          reportedAt: timestamp(sender.reported_at),
        })
        .where(eq(sendersTable.address, sender.address))
        .run();
    }

    return true;
  });

  if (!undone) return false;

  m.forgetParticipants();
  void m.announce();

  return true;
}
