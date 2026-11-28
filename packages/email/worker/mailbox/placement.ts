/**
 * Where conversations are filed, changed by a person or an app: one move
 * for the app, JMAP and MCP, and taking messages to Spam without the rest
 * of their conversation. What a move into or out of Spam teaches the
 * classifier comes with it.
 */
import { createId, inJsonList } from "@open-workspace/core/module";
import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  sql as sqlTemplate,
} from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { conversationFolder } from "../../shared/folder-order";
import type { ConversationPlace } from "../../shared/mail";
import type { FeedbackLabel } from "../../shared/mail-feedback";
import { workspaceBlocksForVerdicts } from "../mail/workspace-safety";
import { mergeConversation, refreshConversation } from "./email-index";
import type { MailboxState } from "./inbound-decision";
import { isRetentionFolder } from "./retention";
import { conversations, drafts, emails } from "./schema";
import {
  mailboxBlockFor,
  recordSenderFeedback,
  senderBlockFor,
  setSenderTrusted,
} from "./senders";
import type { MailboxContext } from "./support";
import { stringListJson } from "./support";

/**
 * Where a move puts conversations: a state, and in the Inbox a custom
 * folder (null takes them out of theirs); what is undefined stays. A
 * folder only counts in the Inbox: elsewhere the conversation keeps its
 * own, to return to.
 */
export type Placement = {
  mailboxState?: MailboxState;
  folderId?: string | null;
};

/** Read final placement after edits and merges, including moves larger than SQLite's bind limit. */
function currentFolders(m: MailboxContext, ids: string[]) {
  const rows = ids.length
    ? m.db
        .select({
          id: conversations.id,
          mailboxState: conversations.mailboxState,
          folderId: conversations.folderId,
          hasIncoming: conversations.hasIncoming,
        })
        .from(conversations)
        .where(inJsonList(conversations.id, ids))
        .all()
    : [];

  return new Map(rows.map((row) => [row.id, conversationFolder(row)]));
}

/**
 * The one way a conversation's place is written: its state and, when
 * given, its folder (a label in the Inbox, kept while it is elsewhere so it
 * returns there). Retention counts from entering Trash or Spam, never from
 * a move within; `stored` says a message was just stored into the
 * conversation, which restarts it there, so new mail keeps its full time.
 * `from` limits it to conversations in that state. The ids it changed.
 */
export function fileConversations(
  sql: SqlStorage,
  ids: readonly string[],
  place: Placement,
  options: { stored?: boolean; from?: MailboxState } = {}
) {
  if (!ids.length) return [];

  const retention = isRetentionFolder(place.mailboxState);

  // Out of the Inbox, its folder stays for when it comes back.
  const folderId =
    place.mailboxState && place.mailboxState !== "active"
      ? undefined
      : place.folderId;

  return sql
    .exec<{ id: string }>(
      `update conversations set
         mailbox_state = coalesce(?, mailbox_state),
         folder_id = ${folderId === undefined ? "folder_id" : "?"},
         state_changed_at = case
           when ? and (? or mailbox_state <> ?) then ? else state_changed_at
         end
       where id in (select cast(value as text) from json_each(?))
         ${options.from ? "and mailbox_state = ?" : ""}
       returning id`,
      place.mailboxState ?? null,
      ...(folderId === undefined ? [] : [folderId]),
      retention ? 1 : 0,
      options.stored ? 1 : 0,
      place.mailboxState ?? "",
      Date.now(),
      stringListJson([...ids]),
      ...(options.from ? [options.from] : [])
    )
    .toArray()
    .map((row) => row.id);
}

/**
 * How strongly a place holds a conversation when its messages ask for
 * different ones (Gmail labels each message, a conversation here has one
 * place): Trash, then Spam, then a custom folder, then the Inbox, then
 * Archive. One order for JMAP moves and imports, and for importers.
 */
export function placementRank(placement: Placement) {
  switch (placement.mailboxState) {
    case "trash": {
      return 5;
    }

    case "spam": {
      return 4;
    }

    case "archive": {
      return 1;
    }

    default: {
      return placement.folderId ? 3 : 2;
    }
  }
}

/** What a person said about a sender, for the workspace to learn from too. */
export type SpamVerdict = {
  emailId: string;
  address: string;
  label: FeedbackLabel;
};

const LEFT_SPAM: ReadonlySet<MailboxState | undefined> = new Set([
  "active",
  "archive",
]);

/**
 * Received messages in `conversationIds`, or (with `emailIds`) those
 * messages and their senders' other received ones in the same
 * conversations: what Spam concerns. A report is about a sender, so their
 * earlier messages in the thread go with the one named.
 */
function spamMessages(
  m: MailboxContext,
  scope:
    | { conversationIds: readonly string[] }
    | { emailIds: readonly string[] }
) {
  if ("conversationIds" in scope) {
    return m.db
      .select({ id: emails.id })
      .from(emails)
      .where(
        and(
          eq(emails.direction, "incoming"),
          inJsonList(emails.conversationId, [...scope.conversationIds])
        )
      )
      .all();
  }

  const sender = sqlTemplate<
    string | null
  >`lower(json_extract(${emails.fromJson}, '$[0].address'))`;

  const named = m.db
    .selectDistinct({
      conversationId: emails.conversationId,
      sender: sender.as("sender"),
    })
    .from(emails)
    .where(
      and(
        eq(emails.direction, "incoming"),
        inJsonList(emails.id, [...scope.emailIds])
      )
    )
    .as("named");

  return m.db
    .select({ id: emails.id })
    .from(emails)
    .innerJoin(
      named,
      and(
        eq(named.conversationId, emails.conversationId),
        sqlTemplate`${named.sender} is ${sender}`
      )
    )
    .where(eq(emails.direction, "incoming"))
    .all();
}

/**
 * One person's verdict on received messages: each sender among them gets
 * one (on their newest message), as Report spam and Not spam record it.
 */
function recordSpamVerdicts(
  m: MailboxContext,
  emailIds: readonly string[],
  label: FeedbackLabel,
  userId: string
) {
  const newest = m.state.storage.sql
    .exec<{ emailId: string; address: string | null }>(
      `select emailId, address from (
         select e.id as emailId,
           json_extract(e.from_json, '$[0].address') as address, row_number() over (
           partition by lower(json_extract(e.from_json, '$[0].address'))
           order by e.timeline_at desc, e.id desc
         ) as position
         from emails e
         where e.direction = 'incoming'
           and e.id in (select cast(value as text) from json_each(?))
       ) where position = 1`,
      stringListJson([...emailIds])
    )
    .toArray();

  return newest.flatMap(({ address, emailId }) => {
    if (!address?.includes("@")) return [];
    const verdict = { address, emailId, label };
    recordSenderFeedback(m.db, {
      ...verdict,
      id: createId("fbk"),
      userId,
      now: Date.now(),
    });

    return [verdict];
  });
}

/**
 * The one way mail goes to Spam because someone said so (Report spam, a
 * block, a move into Spam in the app or over JMAP): the messages Spam
 * concerns (`spamMessages`) leave their conversations for Spam
 * (`moveMessagesToSpam`), and with `userId` each sender gets that
 * person's verdict. Returns the selected messages, their placement and verdicts.
 */
export function fileSpam(
  m: MailboxContext,
  scope: Parameters<typeof spamMessages>[1],
  userId: string | null
) {
  const messages = spamMessages(m, scope);
  const ids = messages.map((row) => row.id);

  // Filter on the manual label: a first report still counts when delivery
  // already filed the message in Spam, but replaying it casts no new vote.
  const labeled =
    userId && ids.length
      ? m.db
          .update(emails)
          .set({ reportLabel: "spam" })
          .where(and(isNull(emails.reportLabel), inJsonList(emails.id, ids)))
          .returning({ id: emails.id, conversationId: emails.conversationId })
          .all()
      : [];

  const places = moveMessagesToSpam(m, ids);
  const stationary = new Set(labeled.map((row) => row.conversationId));

  for (const place of places) stationary.delete(place.from);

  for (const id of stationary) {
    places.push({ from: id, conversationId: id, folder: "spam", left: false });
  }

  return {
    emailIds: ids,
    places,
    verdicts:
      userId && labeled.length
        ? recordSpamVerdicts(
            m,
            labeled.map((row) => row.id),
            "spam",
            userId
          )
        : [],
  };
}

/**
 * The workspace's blocks for moves of conversations to a state
 * (`leaveSpam`'s `workspaceBlocks`), read fresh only when one of them
 * leaves Spam by its move: null when they can't be read.
 */
export function blocksForLeavingSpam(
  m: MailboxContext,
  moves: readonly {
    conversationIds: readonly string[];
    mailboxState: MailboxState | undefined;
  }[]
) {
  const leaving = moves.flatMap((move) =>
    LEFT_SPAM.has(move.mailboxState) ? move.conversationIds : []
  );

  const leaves =
    leaving.length > 0 &&
    m.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          eq(conversations.mailboxState, "spam"),
          inJsonList(conversations.id, leaving)
        )
      )
      .limit(1)
      .get();

  return leaves
    ? workspaceBlocksForVerdicts(m.env.DB)
    : Promise.resolve(new Map<string, number>());
}

/**
 * The one way conversations leave Spam on someone's word (Not spam, a move
 * out of Spam in the app or over JMAP, a reply from there): the received
 * mail is read first, the conversations go to `target`, mail kept apart
 * rejoins its threads, and with `userId` each sender is that person's
 * verdict of not spam. Mail held back by a block (`senderBlockFor`, on its
 * From or envelope sender) is no such verdict: replying "stop" or taking
 * it out of Spam mustn't let a blocked sender back in; Unblock does that.
 * `workspaceBlocks` are the workspace's (null, unknown: no verdicts).
 * The verdict trusts each sender only with `trustSenders`: trusting
 * changes how the mailbox sorts their mail for everyone in it, which only
 * those who may organize it decide. Without `userId` (an app, or an
 * Undo) it is no verdict and trusts nobody. Inside the caller's
 * transaction; where each conversation is now.
 */
export function leaveSpam(
  m: MailboxContext,
  conversationIds: readonly string[],
  target: Placement,
  options: {
    userId: string | null;
    trustSenders: boolean;
    workspaceBlocks: ReadonlyMap<string, number> | null;
    beforeMerge?: (target: string) => void;
  }
) {
  const { sql } = m.state.storage;

  const spamRows = m.db
    .select({ id: conversations.id, folderId: conversations.folderId })
    .from(conversations)
    .where(
      and(
        eq(conversations.mailboxState, "spam"),
        inJsonList(conversations.id, [...conversationIds])
      )
    )
    .all();

  const inSpam = spamRows.map((row) => row.id);

  if (!inSpam.length) return { places: [], verdicts: [] };

  const received = spamMessages(m, { conversationIds: inSpam }).map(
    (row) => row.id
  );

  // No verdict on blocked mail (`senderBlockFor`, as delivery checks it).
  const { workspaceBlocks } = options;

  const judged = workspaceBlocks
    ? m.db
        .select({
          id: emails.id,
          address: sqlTemplate<
            string | null
          >`json_extract(${emails.fromJson}, '$[0].address')`,
          envelopeFrom: emails.envelopeFrom,
        })
        .from(emails)
        .where(inJsonList(emails.id, received))
        .all()
        .flatMap((row) =>
          senderBlockFor(
            { from: row.address, envelopeFrom: row.envelopeFrom },
            workspaceBlocks,
            (address) => mailboxBlockFor(m.db, address)
          )
            ? []
            : [row.id]
        )
    : [];

  fileConversations(sql, inSpam, target);

  // Out of Spam, it no longer says "Reported as spam", verdict or not (an
  // Undo puts reported mail back without one).
  sql.exec(
    `update emails set report_label = null
     where id in (select cast(value as text) from json_each(?))`,
    stringListJson(received)
  );
  const rejoined = rejoinSplitConversations(m, inSpam, options.beforeMerge);

  const verdicts = options.userId
    ? recordSpamVerdicts(m, judged, "not_spam", options.userId)
    : [];

  if (options.trustSenders) {
    const now = Date.now();

    for (const verdict of verdicts) {
      setSenderTrusted(m.db, verdict.address, true, now);
    }
  }

  const foldersAfter = currentFolders(
    m,
    inSpam.map((id) => rejoined.get(id) ?? id)
  );

  const places = spamRows.map(({ id: from, folderId }) => {
    const now = rejoined.get(from) ?? from;

    return {
      from,
      conversationId: now,
      previous: { mailboxState: "spam" as const, folderId },
      folder: foldersAfter.get(now) ?? "inbox",
      left: true,
    };
  });

  return { places, verdicts };
}

/**
 * Moves conversations, as a person or an app asks: those of `ids` that
 * `only` (a condition on `c`, the conversation) allows. Filing in the
 * Inbox (into a folder or out of one) takes only conversations with
 * received mail; sent-only ones stay in Sent. Retention counts from entering Trash or Spam, not from a move
 * within it. Moved out of Spam, mail kept apart rejoins its conversation.
 *
 * With `userId`, the move is that person's verdict on each sender of the
 * received mail (`recordSpamVerdicts`): into Spam reports them, out of it
 * (to Inbox or Archive) says they are not spam, as Report spam and Not
 * spam do (`leaveSpam`: blocked mail, by `workspaceBlocks` and the
 * mailbox's, is no verdict; it trusts them only with `trustSenders`).
 * `emailIds` (JMAP moves name messages) limits a move into Spam to those
 * messages and their senders' (`spamMessages`).
 */
export function placeConversations(
  m: MailboxContext,
  ids: readonly string[],
  target: Placement,
  options: {
    undo?: boolean;
    only?: SQL;
    userId: string | null;
    trustSenders: boolean;
    workspaceBlocks: ReadonlyMap<string, number> | null;
    beforeMerge?: (target: string) => void;
    emailIds?: readonly string[];
  }
) {
  const candidates = [...new Set(ids)];

  if (!candidates.length) return { moved: [], places: [], verdicts: [] };
  const { sql } = m.state.storage;
  const { mailboxState } = target;

  // Filed in the Inbox distribution (a folder, or none) or Spam: received
  // mail only; sent-only threads stay in Sent.
  const toInbox =
    target.folderId !== undefined &&
    (mailboxState === undefined || mailboxState === "active");

  const result = m.db.transaction(() => {
    const found = m.db
      .select({
        id: conversations.id,
        mailboxState: conversations.mailboxState,
        folderId: conversations.folderId,
        hasIncoming: conversations.hasIncoming,
      })
      .from(conversations)
      .where(
        and(
          inJsonList(conversations.id, candidates),
          options.only,
          toInbox || mailboxState === "spam"
            ? eq(conversations.hasIncoming, true)
            : undefined
        )
      )
      .all();

    if (!found.length) return { moved: [], places: [], verdicts: [] };

    const { userId } = options;
    const verdicts: SpamVerdict[] = [];
    const places = new Map<string, ConversationPlace>();
    const filed = new Set<string>();

    // Into Spam goes as Report spam does: the received mail (the emails
    // named, with their senders'), not your replies in the thread (`fileSpam`).
    const intoSpam = found.filter(
      (row) => mailboxState === "spam" && row.mailboxState !== "spam"
    );

    if (intoSpam.length) {
      const reported = fileSpam(
        m,
        options.emailIds
          ? { emailIds: options.emailIds }
          : { conversationIds: intoSpam.map((row) => row.id) },
        userId
      );

      verdicts.push(...reported.verdicts);

      for (const place of reported.places) places.set(place.from, place);

      for (const row of intoSpam) filed.add(row.id);
    }

    // Out of Spam into Inbox or Archive: Not spam (`leaveSpam`).
    const out = LEFT_SPAM.has(mailboxState)
      ? found.filter((row) => row.mailboxState === "spam")
      : [];

    if (out.length) {
      const left = leaveSpam(
        m,
        out.map((row) => row.id),
        target,
        {
          userId,
          trustSenders: options.trustSenders,
          workspaceBlocks: options.workspaceBlocks,
          beforeMerge: options.beforeMerge,
        }
      );

      verdicts.push(...left.verdicts);

      for (const place of left.places) places.set(place.from, place);

      for (const row of out) filed.add(row.id);
    }

    fileConversations(
      sql,
      found.filter((row) => !filed.has(row.id)).map((row) => row.id),
      target
    );

    // Mail kept apart rejoins a thread moved into the Inbox or Archive
    // (from Trash, say): the conversation is merged away into it.
    const rejoined = rejoinSplitConversations(
      m,
      found.map((row) => row.id),
      options.beforeMerge
    );

    // Where the rest are now, and whether they left where they were listed.
    const remaining = found.filter((row) => !places.has(row.id));

    const foldersAfter = currentFolders(
      m,
      remaining.map((row) => rejoined.get(row.id) ?? row.id)
    );

    for (const row of remaining) {
      const conversationId = rejoined.get(row.id) ?? row.id;

      const before = conversationFolder(row);
      const after = foldersAfter.get(conversationId) ?? before;

      places.set(row.id, {
        from: row.id,
        conversationId,
        folder: after,
        previous: {
          mailboxState: row.mailboxState,
          folderId: row.hasIncoming ? row.folderId : undefined,
        },
        left: after !== before || conversationId !== row.id,
      });
    }

    // Archive, Trash and Spam remember a custom folder for the next restore.
    // Undo restores that folder alongside the state in this transaction.
    if (
      options.undo &&
      mailboxState &&
      mailboxState !== "active" &&
      target.folderId !== undefined
    ) {
      fileConversations(
        sql,
        [...places.values()].map((place) => place.conversationId),
        { folderId: target.folderId }
      );
    }

    return {
      moved: found.map((row) => row.id),
      places: [...places.values()],
      verdicts,
    };
  });

  if (result.moved.length) {
    if (result.verdicts.length) m.forgetParticipants();
    void m.announce();

    if (isRetentionFolder(mailboxState)) m.scheduleRetention();
  }

  return result;
}

/**
 * Moves received messages to Spam without the rest of their conversations
 * (sent mail, other people's messages), inside the caller's transaction.
 * A conversation in Inbox or Archive that holds only these messages goes
 * to Spam whole; otherwise they leave for a conversation of their own in
 * Spam that remembers the one they came from, which they rejoin once they
 * are not spam (rejoinSplitConversations), as delivery keeps spam apart.
 * Returns, for each conversation that lost messages to Spam, where they
 * are now (`ConversationPlace`).
 */
export function moveMessagesToSpam(
  m: MailboxContext,
  emailIds: readonly string[]
) {
  const { sql } = m.state.storage;

  const idsQuery = sqlTemplate`(select value from json_each(${stringListJson([...emailIds])}))`;

  const selected = m.db.$with("selected").as(
    m.db
      .select({
        id: emails.id,
        conversationId: emails.conversationId,
        mailboxState: conversations.mailboxState,
        folderId: conversations.folderId,
      })
      .from(emails)
      .innerJoin(conversations, eq(conversations.id, emails.conversationId))
      .where(
        and(
          sqlTemplate`${emails.id} in ${idsQuery}`,
          eq(emails.direction, "incoming"),
          inArray(conversations.mailboxState, ["active", "archive", "trash"])
        )
      )
  );

  // Count the mail left behind once per affected conversation, even for a bulk move.
  const remaining = m.db.$with("remaining").as(
    m.db
      .select({
        conversationId: emails.conversationId,
        hasIncoming:
          sqlTemplate<number>`max(${emails.direction} = 'incoming')`.as(
            "remaining_has_incoming"
          ),
      })
      .from(emails)
      .where(
        and(
          inArray(
            emails.conversationId,
            m.db.select({ id: selected.conversationId }).from(selected)
          ),
          sqlTemplate`${emails.id} not in ${idsQuery}`
        )
      )
      .groupBy(emails.conversationId)
  );

  const rows = m.db
    .with(selected, remaining)
    .select({
      id: selected.id,
      conversationId: selected.conversationId,
      mailboxState: selected.mailboxState,
      folderId: selected.folderId,
      remainingHasIncoming: remaining.hasIncoming,
    })
    .from(selected)
    .leftJoin(remaining, eq(remaining.conversationId, selected.conversationId))
    .all();

  const byConversation = new Map<string, typeof rows>();

  for (const row of rows) {
    const group = byConversation.get(row.conversationId);

    if (group) group.push(row);
    else byConversation.set(row.conversationId, [row]);
  }

  const now = Date.now();
  const places: ConversationPlace[] = [];

  for (const [conversationId, messages] of byConversation) {
    const [first] = messages;

    if (!first) continue;

    const previous = {
      mailboxState: first.mailboxState,
      folderId: first.folderId,
    };

    if (first.remainingHasIncoming === null) {
      // Its folder stays for when it comes back.
      fileConversations(sql, [conversationId], { mailboxState: "spam" });
      places.push({
        from: conversationId,
        conversationId,
        previous,
        folder: "spam",
        left: true,
      });
      continue;
    }

    const spamId = createId("conv");
    const ids = stringListJson(messages.map((message) => message.id));

    sql.exec(
      `insert into conversations (
         id, latest_email_id, timeline_at, mailbox_state, folder_id, state_changed_at
       ) values (?, ?, 0, 'spam', null, ?)`,
      spamId,
      first.id,
      now
    );
    sql.exec(
      `update emails set conversation_id = ?, split_from_conversation_id = ?
       where id in (select cast(value as text) from json_each(?))`,
      spamId,
      conversationId,
      ids
    );
    sql.exec(
      `update email_search set conversation_id = ?
       where email_id in (select cast(value as text) from json_each(?))`,
      spamId,
      ids
    );

    // The editor reopens a draft in its source message's thread. An already
    // open editor must reload before saving the old thread back over this one.
    m.db
      .update(drafts)
      .set({
        conversationId: spamId,
        version: sqlTemplate`${drafts.version} + 1`,
      })
      .where(
        inJsonList(
          drafts.sourceEmailId,
          messages.map((message) => message.id)
        )
      )
      .run();

    refreshConversation(sql, spamId);
    refreshConversation(sql, conversationId);

    places.push({
      from: conversationId,
      conversationId: spamId,
      previous,
      folder: "spam",
      // An active thread that now holds only outgoing mail moves to Sent.
      left:
        conversationFolder({
          ...previous,
          hasIncoming: Boolean(first.remainingHasIncoming),
        }) !== conversationFolder(previous),
    });
  }

  return places;
}

/**
 * Puts mail kept out of a conversation as spam (#25) back into it, once
 * its own conversation has left Spam: by Not spam, a move in the app or
 * over JMAP, or a reply sent from here. Call it inside the transaction
 * that moved `conversationIds`; only those now in Inbox or Archive that
 * hold a message marked with `split_from_conversation_id` are touched, so
 * conversations threaded elsewhere (an import's, say) are never merged.
 *
 * The marked message names the conversation it was kept out of. When that
 * conversation is gone, the message's own threading headers are resolved
 * again. The conversation rejoins its target when the target is in Inbox
 * or Archive; a target in Trash or Spam is not brought back by it, and the
 * conversation stays where it was moved. Either way the decision is final
 * and the mark is cleared.
 *
 * The rescued message is placed as a legitimate reply would be: moved to
 * Inbox (or a custom folder), the target becomes active and takes that
 * folder (else keeps its own). Moved to Archive, the target stays where it
 * is. Returns, for each merged conversation, the one its messages are in.
 */
export function rejoinSplitConversations(
  m: MailboxContext,
  conversationIds: string[],
  beforeMerge?: (target: string) => void
) {
  const merged = new Map<string, string>();

  if (!conversationIds.length) return merged;

  const marked = m.db
    .select({
      emailId: emails.id,
      conversationId: conversations.id,
      mailboxState: conversations.mailboxState,
      folderId: conversations.folderId,
      splitFrom: emails.splitFromConversationId,
      inReplyTo: emails.inReplyToJson,
      references: emails.referencesJson,
    })
    .from(emails)
    .innerJoin(conversations, eq(conversations.id, emails.conversationId))
    .where(
      and(
        inJsonList(conversations.id, conversationIds),
        inArray(conversations.mailboxState, ["active", "archive"]),
        isNotNull(emails.splitFromConversationId)
      )
    )
    .all();

  const groups = new Map<string, typeof marked>();

  for (const row of marked) {
    groups.set(row.conversationId, [
      ...(groups.get(row.conversationId) ?? []),
      row,
    ]);
  }

  for (const [conversationId, rows] of groups) {
    const targets = new Set(
      rows.map((row) => splitTarget(m, conversationId, row))
    );

    const [target, ...others] = targets;

    m.db
      .update(emails)
      .set({ splitFromConversationId: null })
      .where(
        and(
          eq(emails.conversationId, conversationId),
          isNotNull(emails.splitFromConversationId)
        )
      )
      .run();

    if (!target || others.length) continue;
    const [moved] = rows;

    if (!moved) continue;
    beforeMerge?.(target);
    mergeConversation(m.state.storage.sql, conversationId, target);

    if (moved.mailboxState === "active") {
      fileConversations(m.state.storage.sql, [target], {
        mailboxState: "active",
        folderId: moved.folderId ?? undefined,
      });
    }

    merged.set(conversationId, target);
  }

  return merged;
}

/**
 * The conversation a marked message rejoins, or null: the one it was kept
 * out of, else (when that one is gone) its parent's, while that
 * conversation is in Inbox or Archive.
 */
function splitTarget(
  m: MailboxContext,
  conversationId: string,
  row: { splitFrom: string | null; inReplyTo: string[]; references: string[] }
) {
  const placeOf = (id: string) =>
    m.db
      .select({ mailboxState: conversations.mailboxState })
      .from(conversations)
      .where(eq(conversations.id, id))
      .all()[0];

  let targetId = row.splitFrom;
  let target = targetId ? placeOf(targetId) : undefined;

  if (!target) {
    const parent = m.resolveParent(row.inReplyTo, row.references);
    targetId = parent?.conversationId ?? null;
    target = targetId ? placeOf(targetId) : undefined;
  }

  return targetId &&
    targetId !== conversationId &&
    (target?.mailboxState === "active" || target?.mailboxState === "archive")
    ? targetId
    : null;
}
