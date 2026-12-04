import { createDb, workspaceDomains } from "@open-workspace/core/module";
import { notInArray } from "drizzle-orm";

import { mailboxes } from "../db/schema";

/**
 * Domains of existing mailboxes that `domains` no longer lists, sorted.
 * Those addresses stay: they still receive, send, open, share, change, and
 * can be deleted, but no new address can be created on such a domain.
 */
export async function unlistedMailboxDomains(binding: D1Database) {
  const rows = await createDb(binding)
    .selectDistinct({ domain: mailboxes.domain })
    .from(mailboxes)
    .where(notInArray(mailboxes.domain, workspaceDomains()))
    .orderBy(mailboxes.domain);

  return rows.map((row) => row.domain);
}

let checked: Promise<void> | null = null;

/**
 * Logs an error once per isolate when mailboxes sit on a domain that
 * `domains` dropped. The deploy cannot catch this itself (Alchemy does
 * not read D1), so the Worker says so in its logs and the admin screen
 * lists the domains. A failed check is retried by the next request.
 */
export function reportUnlistedMailboxDomains(binding: D1Database) {
  checked ??= unlistedMailboxDomains(binding).then(
    (unlisted) => {
      if (unlisted.length === 0) return;

      console.error(
        `Mailboxes exist on domains that alchemy.run.ts no longer lists in domains: ${unlisted.join(", ")}. ` +
          "They keep working, but no new address can be created there. " +
          "Add them back to domains, or give those people and teams addresses on a listed domain and delete the old ones."
      );
    },
    (cause: unknown) => {
      checked = null;
      console.error(
        "Could not check mailbox domains against the workspace's domains",
        cause
      );
    }
  );

  return checked;
}
