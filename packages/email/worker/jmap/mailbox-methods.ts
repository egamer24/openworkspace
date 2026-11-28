/** Mailbox/get and Mailbox/query. */
import { z } from "zod";

import { sortFolders } from "../../shared/folder-order";
import { mailboxStub } from "../mailbox";
import type { JmapMailboxRow } from "../mailbox/jmap-mailboxes";
import type { RequestState } from "./method-core";
import {
  account,
  accountId,
  accountRights,
  idList,
  methodIssue,
  pick,
  properties,
} from "./method-core";

// ------------------------------------------------------------------ mailbox

function mailboxObject(
  row: JmapMailboxRow,
  rights: ReturnType<typeof accountRights>
) {
  return {
    ...row,
    parentId: null,
    myRights: {
      mayReadItems: true,
      mayAddItems:
        row.role === "drafts"
          ? rights.submit
          : rights.organize && row.role !== "sent",
      mayRemoveItems: rights.organize,
      maySetSeen: rights.organize && row.role !== "drafts",
      maySetKeywords: false,
      mayCreateChild: false,
      mayRename: false,
      mayDelete: false,
      maySubmit: rights.submit,
    },
    isSubscribed: true,
  };
}

export const mailboxGetArguments = z.object({
  accountId,
  ids: idList.nullish(),
  properties,
});

export async function mailboxGet(
  state: RequestState,
  args: z.output<typeof mailboxGetArguments>
) {
  const owner = account(state, args.accountId);

  const rights = accountRights(owner, state.context.scopes);

  const withCounts =
    !args.properties ||
    ["totalEmails", "unreadEmails", "totalThreads", "unreadThreads"].some(
      (property) => args.properties?.includes(property)
    );

  const { state: mailboxState, mailboxes } = await mailboxStub(
    state.context.env,
    owner.id
  ).jmapMailboxes(state.context.user.id, withCounts);

  const ids = args.ids ?? mailboxes.map((row) => row.id);
  const byId = new Map(mailboxes.map((row) => [row.id, row]));

  return {
    accountId: owner.id,
    state: mailboxState,
    list: ids.flatMap((id) => {
      const row = byId.get(id);

      return row ? [pick(mailboxObject(row, rights), args.properties)] : [];
    }),
    notFound: ids.filter((id) => !byId.has(id)),
  };
}

const mailboxComparator = z
  .object({
    property: z.string(),
    isAscending: z.boolean().default(true),
    collation: z.string().nullish(),
  })
  .superRefine(({ property, collation }, context) => {
    if (
      (property !== "sortOrder" && property !== "name") ||
      (property === "name" && collation != null)
    ) {
      methodIssue(
        context,
        "unsupportedSort",
        "Mailboxes sort by sortOrder or name with the default collation"
      );
    }
  });

export const mailboxQueryArguments = z.object({
  accountId,
  filter: z
    .object({
      /** null matches the mailboxes without a role. */
      role: z.string().nullable().optional(),
      hasAnyRole: z.boolean().optional(),
      isSubscribed: z.boolean().optional(),
      name: z.string().optional(),
      parentId: z.string().nullish(),
    })
    .catchall(
      z.unknown().superRefine((_, context) => {
        methodIssue(context, "unsupportedFilter", "Unsupported Mailbox filter");
      })
    )
    .nullish(),
  sort: z.array(mailboxComparator).nullish(),
  position: z.number().int().nullish(),
  limit: z.number().int().nonnegative().nullish(),
});

export async function mailboxQuery(
  state: RequestState,
  args: z.output<typeof mailboxQueryArguments>
) {
  const owner = account(state, args.accountId);

  const { state: mailboxState, mailboxes } = await mailboxStub(
    state.context.env,
    owner.id
  ).jmapMailboxes(state.context.user.id, false);

  const role = args.filter?.role;
  const name = args.filter?.name?.toLowerCase();

  const matching = mailboxes.filter(
    (row) =>
      args.filter?.parentId == null &&
      args.filter?.isSubscribed !== false &&
      (args.filter?.hasAnyRole === undefined ||
        args.filter.hasAnyRole === (row.role !== null)) &&
      (role === undefined || row.role === role) &&
      (name === undefined || row.name.toLowerCase().includes(name))
  );

  const sort = args.sort ?? [];

  const ordered = sort.length
    ? matching.sort((left, right) => {
        for (const { property, isAscending } of sort) {
          const difference =
            property === "sortOrder"
              ? left.sortOrder - right.sortOrder
              : left.name.localeCompare(right.name, undefined, {
                  sensitivity: "accent",
                });

          if (difference) return isAscending ? difference : -difference;
        }

        return left.id.localeCompare(right.id);
      })
    : sortFolders(matching);

  const ids = ordered.map((row) => row.id);

  const requested = args.position ?? 0;

  const position =
    requested < 0 ? Math.max(0, ids.length + requested) : requested;

  return {
    accountId: owner.id,
    queryState: mailboxState,
    canCalculateChanges: false,
    position,
    ids: ids.slice(
      position,
      args.limit == null ? undefined : position + args.limit
    ),
    total: ids.length,
  };
}
