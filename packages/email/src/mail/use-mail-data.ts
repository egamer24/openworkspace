import { responseJson, useAuth } from "@open-workspace/core/ui";
import {
  queryOptions,
  skipToken,
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import { mailApi } from "../lib/mail-api";
import {
  conversationQuery,
  conversationsQuery,
  foldersQuery,
  mailboxesQuery,
  prefetchConversation,
} from "./mail-queries";
import {
  applyMailboxChange,
  beginOwnChange,
  ownChangeDone,
  ownChangeFailed,
  ownChangeKey,
  ownChangeSettled,
} from "./mail-query-cache";
import type { OwnChange, UndoSnapshot } from "./mail-query-cache";
import type { Folder, MessageDetail } from "./types";

export function useMailboxes() {
  return useQuery(mailboxesQuery());
}

export function useFolders(mailboxId: string | undefined) {
  return useQuery(foldersQuery(mailboxId));
}

export function useRecipientSuggestions(
  mailboxId: string | undefined,
  query: string,
  active: boolean
) {
  return useQuery({
    queryKey: ["recipient-suggestions", mailboxId, query],
    queryFn: mailboxId
      ? async ({ signal }) =>
          responseJson(
            await mailApi.api.mail.mailboxes[":id"][
              "recipient-suggestions"
            ].$get(
              { param: { id: mailboxId }, query: { q: query, limit: "8" } },
              { init: { signal } }
            )
          )
      : skipToken,
    enabled: active,
    staleTime: 30_000,
  });
}

/**
 * A list of conversations. While another one loads (a folder, mailbox,
 * search or filter not seen yet), the one before stays as placeholder data
 * (`isPlaceholderData`), so the list is never replaced by a skeleton; Unread
 * starts from the cached full list's unread rows.
 */
export function useConversations(
  mailboxId: string | undefined,
  folder: Folder,
  search: string,
  unreadOnly: boolean
) {
  const client = useQueryClient();

  return useInfiniteQuery({
    ...conversationsQuery(mailboxId, folder, search, unreadOnly),
    enabled: Boolean(mailboxId),
    placeholderData: (previous) => {
      const all = unreadOnly
        ? client.getQueryData<NonNullable<typeof previous>>(
            conversationsQuery(mailboxId, folder, search, false).queryKey
          )
        : undefined;

      if (!all) return previous;

      return {
        ...all,
        pages: all.pages.map((page) => ({
          ...page,
          conversations: page.conversations.filter((item) => item.isUnread),
        })),
      };
    },
  });
}

export function useConversation(
  mailboxId: string | undefined,
  conversationId: string | undefined,
  matchId?: string
) {
  return useInfiniteQuery(
    conversationQuery(mailboxId, conversationId, matchId)
  );
}

/**
 * Starts loading a conversation the person is about to open (pointer
 * resting on its row, keyboard focus, or the next and previous one), with
 * the bodies it opens with, so the reader can show it at once.
 */
export function usePrefetchConversation() {
  const client = useQueryClient();

  return (
    mailboxId: string | undefined,
    conversationId: string | undefined,
    matchId?: string
  ) => {
    if (!mailboxId || !conversationId) return;
    void prefetchConversation(client, mailboxId, conversationId, matchId);
  };
}

function senderIntelQuery(mailboxId: string, messageId: string) {
  return queryOptions({
    queryKey: ["sender-intel", mailboxId, messageId],
    queryFn: async ({ signal }) =>
      responseJson(
        await mailApi.api.mail.messages[":id"]["sender-intel"].$get(
          {
            param: { id: messageId },
            query: { mailboxId },
          },
          { init: { signal } }
        )
      ),
    staleTime: 5 * 60_000,
  });
}

/**
 * The reader gets a conversation before the sender lookups (DNS, blocklists)
 * of messages that had none finish; this fetches each one's result and
 * shows it in place of the pending state. A later read of the conversation
 * has the result stored, so it no longer reports the message pending.
 */
export function useSenderIntel(
  mailboxId: string | undefined,
  messages: MessageDetail[]
) {
  const pending = mailboxId
    ? messages.filter((message) => message.senderIntelPending)
    : [];

  const intel = useQueries({
    queries: mailboxId
      ? pending.map((message) => senderIntelQuery(mailboxId, message.id))
      : [],
    combine: (results) =>
      new Map(
        pending.flatMap((message, index) => {
          const data = results[index]?.data;

          return data ? [[message.id, data] as const] : [];
        })
      ),
  });

  return messages.map((message) => {
    const filled = message.senderIntelPending && intel.get(message.id);

    if (!filled) return message;
    const { ok: _ok, ...found } = filled;

    return { ...message, ...found };
  });
}

export function useResendMessage() {
  const client = useQueryClient();

  return useMutation({
    mutationFn: async ({ id, mailboxId }: { id: string; mailboxId: string }) =>
      responseJson(
        await mailApi.api.mail.messages[":id"]["send-again"].$post({
          param: { id },
          query: { mailboxId },
        })
      ),
    onSuccess: (_result, { mailboxId }) =>
      applyMailboxChange(client, mailboxId),
  });
}

/** `scope.mailboxId` keys it as an own change of the mailbox (`ownChangeKey`). */
export function useSetMessageRead(scope: { mailboxId: string | undefined }) {
  const client = useQueryClient();
  const { user } = useAuth();

  return useMutation({
    mutationKey: ownChangeKey(scope.mailboxId),
    mutationFn: async ({
      id,
      mailboxId,
      isRead,
    }: {
      id: string;
      mailboxId: string;
      conversationId: string;
      isRead: boolean;
    }) =>
      responseJson(
        await mailApi.api.mail.messages[":id"].read.$patch({
          param: { id },
          query: { mailboxId },
          json: { isRead },
        })
      ),
    // The message, its row and the counts change at once; the answer's
    // versions say the cache has the change, so its echo reads nothing.
    onMutate: ({ id, mailboxId, conversationId, isRead }) =>
      beginOwnChange(client, mailboxId, {
        type: "message-read",
        conversationId,
        messageId: id,
        isRead,
        reader: user ? { userId: user.id, name: user.name } : undefined,
      }),
    onError: (_error, input, change) =>
      ownChangeFailed(client, input.mailboxId, change),
    onSuccess: ({ previousVersion, version }, input, change) =>
      ownChangeDone(client, input.mailboxId, change, {
        previousVersion,
        version,
      }),
    onSettled: (_result, _error, input) =>
      ownChangeSettled(client, input.mailboxId),
  });
}

export type BulkConversationAction =
  | { type: "read"; isRead: boolean }
  | {
      type: "update";
      update: {
        mailboxState?: "active" | "archive" | "spam" | "trash";
        folderId?: string | null;
      };
      /** Puts them back as an Undo: no spam verdict, nobody trusted. */
      undo?: boolean;
    }
  /** Report spam of each conversation's received mail. */
  | { type: "report" }
  /** Not spam for each conversation's received mail, out of Spam. */
  | { type: "not_spam" }
  | { type: "delete_permanently" };

export type BulkConversationInput = {
  mailboxId: string;
  /** Where the conversations were acted on: only those still there change. */
  sourceFolderId: string;
  conversationIds: string[];
  action: BulkConversationAction;
  undoSnapshot?: UndoSnapshot;
};

function filingUpdate(
  action: Extract<
    BulkConversationAction,
    { type: "report" | "not_spam" | "update" }
  >
) {
  if (action.type === "update") return action.update;

  return {
    mailboxState:
      action.type === "report" ? ("spam" as const) : ("active" as const),
  };
}

/** What a bulk action does to the cache at once (`beginOwnChange`). */
export function bulkOwnChange(
  {
    sourceFolderId,
    conversationIds,
    action,
    undoSnapshot,
  }: BulkConversationInput,
  reader?: { userId: string; name: string }
) {
  if (action.type === "read") {
    return {
      type: "read",
      sourceFolderId,
      conversationIds,
      isRead: action.isRead,
      reader,
    } satisfies OwnChange;
  }

  if (action.type === "delete_permanently") {
    return { type: "delete", conversationIds } satisfies OwnChange;
  }

  // Report spam goes into Spam, Not spam out of it, as a move does.

  return {
    type: "move",
    sourceFolderId,
    conversationIds,
    update: filingUpdate(action),
    undoSnapshot,
  } satisfies OwnChange;
}

/**
 * Moving, marking, reporting and deleting conversations: shown at once
 * (`beginOwnChange`) and put back if the server refuses. Every answer says
 * how many changed and where they went.
 */
export function useBulkConversationAction(scope: {
  mailboxId: string | undefined;
}) {
  const client = useQueryClient();
  const { user } = useAuth();

  return useMutation({
    mutationKey: ownChangeKey(scope.mailboxId),
    mutationFn: async ({
      mailboxId,
      sourceFolderId,
      conversationIds,
      action,
    }: BulkConversationInput) => {
      const filing =
        action.type === "report" ||
        action.type === "not_spam" ||
        action.type === "update";

      const undo = action.type === "update" && action.undo;

      return responseJson(
        await mailApi.api.mail.conversations.bulk.$patch({
          query: { mailboxId },
          json: filing
            ? {
                type: "update",
                conversationIds,
                sourceFolderId,
                update: filingUpdate(action),
                undo,
                offerUndo: !undo,
              }
            : { conversationIds, ...action },
        })
      );
    },
    onMutate: (input) =>
      beginOwnChange(
        client,
        input.mailboxId,
        bulkOwnChange(
          input,
          user ? { userId: user.id, name: user.name } : undefined
        )
      ),
    onError: (_error, input, change) =>
      ownChangeFailed(client, input.mailboxId, change),
    onSuccess: (_result, { mailboxId, action }, change) => {
      ownChangeDone(client, mailboxId, change);

      // A verdict trusts senders (Not spam) and changes who the mailbox
      // hears from.
      if (action.type === "report" || action.type === "not_spam") {
        void client.invalidateQueries({
          queryKey: ["blocked-senders", mailboxId],
        });
        void client.invalidateQueries({
          queryKey: ["recipient-suggestions", mailboxId],
        });
      }
    },
    onSettled: (_result, _error, input) =>
      ownChangeSettled(client, input.mailboxId),
  });
}
