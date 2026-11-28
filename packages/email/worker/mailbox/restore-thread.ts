import { eq } from "drizzle-orm";

import { mergeConversation } from "./email-index";
import { conversations } from "./schema";
import type { MailboxContext } from "./support";

function existingThread(m: MailboxContext, id: string | undefined) {
  if (!id) return undefined;

  return m.db
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.id, id))
    .get()?.id;
}

/** A snapshot's original thread, or the local thread identified by a duplicate. */
export function restoredThread(m: MailboxContext, source: string) {
  return (
    existingThread(m, source) ??
    existingThread(
      m,
      m.state.storage.kv.get<string>(`restore-thread:${source}`)
    )
  );
}

export function rememberRestoredThread(
  m: MailboxContext,
  source: string,
  provisional: string,
  matched: string
) {
  if (matched === provisional) return;

  // A second match in another local thread must not merge two existing threads.
  const target = restoredThread(m, source);

  if (target && target !== matched) return;

  const merged = m.state.storage.transactionSync(() => {
    if (!target) m.state.storage.kv.put(`restore-thread:${source}`, matched);

    // Earlier snapshot lines may already have created a temporary thread.
    if (!existingThread(m, provisional)) return false;
    mergeConversation(m.state.storage.sql, provisional, matched);

    return true;
  });

  if (merged) void m.announce({ push: false });
}
