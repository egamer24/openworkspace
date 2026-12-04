import type { ModuleResource } from "@open-workspace/core/module";
import { eq } from "drizzle-orm";

import { mailboxAddressSql } from "../db/mailboxes";
import { mailboxAccess, mailboxes } from "../db/schema";

/**
 * Mailboxes, as mail events are about them: an inbox stores the mail, so a
 * webhook or an MCP subscription names inboxes, and gets their mail while
 * its person can open them.
 */
export const mailboxResource: ModuleResource = {
  label: "Mailboxes",
  argument: {
    name: "mailboxes",
    description:
      "Mailbox ids to listen to (list_mailboxes). Defaults to every mailbox you can open, including ones shared with you later.",
  },
  access: {
    from: mailboxAccess,
    resourceId: mailboxAccess.mailboxId,
    userId: mailboxAccess.userId,
  },
  list: (db) =>
    db
      .select({
        id: mailboxes.id,
        label: mailboxAddressSql,
        description: mailboxes.displayName,
      })
      .from(mailboxes)
      .where(eq(mailboxes.delivery, "inbox"))
      .orderBy(mailboxes.displayName),
};
