import { responseJson } from "@open-workspace/core/ui";
import type { SuccessfulResponse } from "@open-workspace/core/ui";
import { queryOptions } from "@tanstack/react-query";

import type { MailboxDelivery } from "../../shared/addresses";
import { mailApi } from "../lib/mail-api";

export type { AdminTeam, AdminUser } from "@open-workspace/core/ui";

type AdminMailboxesResponse = SuccessfulResponse<
  Awaited<ReturnType<typeof mailApi.api.admin.mailboxes.$get>>
>;

/** Every address in the workspace, for people who manage people or teams. */
export const adminMailboxesQuery = queryOptions({
  queryKey: ["admin-mailboxes"],
  queryFn: async () => responseJson(await mailApi.api.admin.mailboxes.$get()),
});

export type AdminMailbox = AdminMailboxesResponse["mailboxes"][number];

/** What an address section gets in either editor: the address as the form has it. */
type EditedAddress = {
  mailboxId: string;
  address: string;
  displayName: string;
  /**
   * How it delivers: its own mailbox, a mailing list (teams), an alias, or
   * a forward. The editor's current choice, which may not be saved yet.
   */
  delivery: MailboxDelivery;
  /** A forward's outside addresses as the form has them; empty otherwise. */
  forwardTo: string[];
};

/** A team's address, as a section of its editor gets it. */
export type TeamAddress = EditedAddress & { teamId: string };

/** A person's address, as a section of its editor gets it. */
export type UserAddress = EditedAddress & {
  userId: string;
  /** Their primary address, which always keeps its own mailbox. */
  isPrimary: boolean;
};
