import { inJsonList } from "@open-workspace/core/module";
/** The mailbox as JMAP sees it: state, changes, queries and moves. */
import { eq } from "drizzle-orm";

import { DRAFTS_FOLDER_ID } from "../../shared/folder-order";
import {
  changedSince,
  currentSeq,
  jmapChanges as jmapChangeLog,
  jmapState as jmapStateOf,
  stateOf,
  stateSeq,
} from "./jmap-change-log";
import { mailboxIds, mailboxes } from "./jmap-mailboxes";
import { placementForChange } from "./jmap-placement";
import type { MailboxChange } from "./jmap-placement";
import {
  countQueryEmails,
  emailPlacement as jmapEmailPlacement,
  queryChangedEmails,
  queryEmails as queryJmapEmails,
  threadEmails as jmapThreadEmails,
} from "./jmap-store";
import {
  blocksForLeavingSpam,
  placeConversations,
  placementRank,
} from "./placement";
import type { Placement, SpamVerdict } from "./placement";
import { emails, folders } from "./schema";
import type { MailboxContext } from "./support";

export function jmapState(m: MailboxContext) {
  return jmapStateOf(m.db);
}

/** Foo/changes for this person; null: resync instead. */
export function jmapChanges(
  m: MailboxContext,
  input: Parameters<typeof jmapChangeLog>[1]
) {
  const changes = jmapChangeLog(m, input);

  if (!changes || input.type !== "Mailbox" || !changes.emailsChanged) {
    return changes;
  }

  // Mail changed, so any mailbox's counts may have: all of them updated.
  const updated = mailboxIds(m).filter(
    (id) => !changes.created.includes(id) && !changes.destroyed.includes(id)
  );

  // More than the client takes at once: it reads the mailboxes again.
  if (
    input.maxChanges !== null &&
    changes.created.length + changes.destroyed.length + updated.length >
      input.maxChanges
  ) {
    return null;
  }

  return { ...changes, updated };
}

export function jmapMailboxes(
  m: MailboxContext,
  userId: string,
  withCounts: boolean
) {
  return {
    state: jmapStateOf(m.db),
    mailboxes: mailboxes(m, userId, withCounts),
  };
}

export function jmapQueryEmails(
  m: MailboxContext,
  input: Parameters<typeof queryJmapEmails>[1]
) {
  const page = queryJmapEmails(m, input);

  return page && { ...page, state: jmapStateOf(m.db) };
}

/**
 * Email/queryChanges (RFC 8620 §5.6): every email that changed since the
 * state is removed and, where the query lists it now, added back at its
 * index. Emails that didn't change can't have joined, left or moved in
 * the list, so this turns the old list into the current one. With
 * collapseThreads a changed email can change its thread's representative,
 * so every email of a changed thread counts as changed. Null: resync.
 */
export function jmapQueryChanges(
  m: MailboxContext,
  input: Parameters<typeof queryChangedEmails>[1] & {
    sinceQueryState: string;
  }
) {
  const current = currentSeq(m.db);
  const state = stateOf(current);

  const unchanged = () => ({
    state,
    removed: [],
    added: [],
    total: input.calculateTotal ? countQueryEmails(m, input) : null,
  });

  if (input.sinceQueryState === state) return unchanged();
  const since = stateSeq(m.db, input.sinceQueryState, current);

  if (since === null) return null;
  const changed = changedSince(m.db, "Email", since, input.userId);
  const removed = new Set(changed);

  const collapse =
    input.collapseThreads && input.filter.inMailbox !== DRAFTS_FOLDER_ID;

  const threads = collapse
    ? changedSince(m.db, "Thread", since, input.userId)
    : new Set<string>();

  if (!changed.size && !threads.size) return unchanged();

  if (collapse) {
    for (const row of m.db
      .select({ conversationId: emails.conversationId })
      .from(emails)
      .where(inJsonList(emails.id, [...changed]))
      .all()) {
      threads.add(row.conversationId);
    }

    for (const row of m.db
      .select({ id: emails.id })
      .from(emails)
      .where(inJsonList(emails.conversationId, [...threads]))
      .all()) {
      removed.add(row.id);
    }
  }

  const { added, total } = queryChangedEmails(m, input, removed, threads);

  for (const { id } of added) removed.add(id);

  return {
    state,
    removed: [...removed],
    added,
    total,
  };
}

export function jmapThreads(m: MailboxContext, ids: string[], userId: string) {
  return {
    state: jmapStateOf(m.db),
    threads: [...jmapThreadEmails(m, ids, userId)].map(([id, emailIds]) => ({
      id,
      emailIds,
    })),
  };
}

/**
 * Applies Email/set changes to emails' Mailboxes, as `by.userId` asks
 * (`placeConversations`: into or out of Junk is their verdict, trusting
 * senders only with `by.trustSenders`). Each
 * conversation is filed once, by the strongest placement its emails ask
 * for (`placementForChange`). `refused` names emails whose change can't
 * apply, or whose conversation can't go there (sent-only mail stays out of
 * the Inbox, as in the app); `notFound` those that aren't here.
 */
export async function jmapChangeMailboxes(
  m: MailboxContext,
  changes: { emailId: string; change: MailboxChange }[],
  by: { userId: string; trustSenders: boolean }
) {
  const current = jmapEmailPlacement(
    m.db,
    by.userId,
    changes.map((item) => item.emailId)
  );

  const refused: string[] = [];
  const notFound: string[] = [];
  const asked = new Map<string, { placement: Placement; emailIds: string[] }>();

  // A bulk move usually names the same destination for every message.
  const knownFolders = new Map<string, boolean>();

  const folderExists = (id: string) => {
    const known = knownFolders.get(id);

    if (known !== undefined) return known;

    const exists = Boolean(
      m.db
        .select({ id: folders.id })
        .from(folders)
        .where(eq(folders.id, id))
        .get()
    );

    knownFolders.set(id, exists);

    return exists;
  };

  for (const { emailId, change } of changes) {
    const place = current.get(emailId);

    if (!place) {
      notFound.push(emailId);
      continue;
    }

    const { conversationId } = place;
    const placement = placementForChange(folderExists, place, change);

    if (placement === "unchanged") continue;

    if (!placement) {
      refused.push(emailId);
      continue;
    }

    const known = asked.get(conversationId);

    if (known) {
      known.emailIds.push(emailId);

      if (placementRank(placement) > placementRank(known.placement)) {
        known.placement = placement;
      }
    } else asked.set(conversationId, { placement, emailIds: [emailId] });
  }

  // Conversations bound for the same place move together.
  const groups = new Map<
    string,
    { placement: Placement; conversationIds: string[]; emailIds: string[] }
  >();

  for (const [conversationId, { placement, emailIds }] of asked) {
    const key = JSON.stringify(placement);

    const group = groups.get(key) ?? {
      placement,
      conversationIds: [],
      emailIds: [],
    };

    group.conversationIds.push(conversationId);
    group.emailIds.push(...emailIds);
    groups.set(key, group);
  }

  const verdicts: SpamVerdict[] = [];

  const workspaceBlocks = await blocksForLeavingSpam(
    m,
    [...groups.values()].map((group) => ({
      conversationIds: group.conversationIds,
      mailboxState: group.placement.mailboxState,
    }))
  );

  for (const group of groups.values()) {
    // Into Junk go the emails named (and their senders'), not the thread.
    const placed = placeConversations(
      m,
      group.conversationIds,
      group.placement,
      {
        ...by,
        workspaceBlocks,
        emailIds:
          group.placement.mailboxState === "spam" ? group.emailIds : undefined,
      }
    );

    verdicts.push(...placed.verdicts);
    const moved = new Set(placed.moved);

    refused.push(
      ...group.emailIds.filter(
        (emailId) => !moved.has(current.get(emailId)?.conversationId ?? "")
      )
    );
  }

  return { verdicts, refused, notFound };
}
