import { ApiError, responseJson } from "@open-workspace/core/ui";
import {
  infiniteQueryOptions,
  queryOptions,
  skipToken,
} from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

import { CONVERSATION_PAGE_SIZE } from "../../shared/mail";
import { mailApi } from "../lib/mail-api";
import { folderAfterMailboxSwitch } from "./mail-folders";
import type { MessageDetail } from "./types";

/**
 * Query definitions shared by the mail screen's hooks and by the prefetch
 * that starts them before the screen's code has loaded (see client.tsx).
 * Kept free of UI imports so the app's entry stays small.
 */

export const MESSAGE_PAGE_SIZE = 25;

/**
 * Realtime updates (with versions) say when mail data changed, so cached
 * conversations stay fresh for a while: reopening one shows it at once.
 */
const CONVERSATION_STALE_MS = 5 * 60_000;

/** A 4xx (no access, unknown folder) will not change by asking again. */
function retryServerErrors(failureCount: number, error: Error) {
  if (error instanceof ApiError && error.status < 500) return false;

  return failureCount < 1;
}

export function mailboxesQuery() {
  return queryOptions({
    queryKey: ["mailboxes"],
    queryFn: async ({ signal }) =>
      responseJson(
        await mailApi.api.mail.mailboxes.$get(undefined, {
          init: { signal },
        })
      ),
  });
}

/** A list's first page has no cursor; later pages pass the one before's. */
const FIRST_PAGE: string | undefined = undefined;

export function foldersQuery(mailboxId: string | undefined) {
  return queryOptions({
    queryKey: ["folders", mailboxId],
    queryFn: mailboxId
      ? async ({ signal }) =>
          responseJson(
            await mailApi.api.mail.mailboxes[":id"].folders.$get(
              { param: { id: mailboxId } },
              { init: { signal } }
            )
          )
      : skipToken,
    retry: retryServerErrors,
  });
}

export function conversationsQuery(
  mailboxId: string | undefined,
  folder: string,
  search: string,
  unreadOnly: boolean
) {
  return infiniteQueryOptions({
    queryKey: ["conversations", mailboxId, folder, search, unreadOnly],
    initialPageParam: FIRST_PAGE,
    queryFn: mailboxId
      ? async ({ pageParam, signal }) =>
          responseJson(
            await mailApi.api.mail.conversations.$get(
              {
                query: {
                  mailboxId,
                  folder,
                  limit: String(CONVERSATION_PAGE_SIZE),
                  cursor: pageParam,
                  search: search || undefined,
                  unreadOnly: unreadOnly ? "true" : undefined,
                },
              },
              { init: { signal } }
            )
          )
      : skipToken,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: retryServerErrors,
  });
}

/** A mailbox switch opens a fresh list with its search and unread filter cleared. */
export async function prefetchMailboxSwitch(
  client: QueryClient,
  mailboxId: string,
  currentFolder: string,
  selectedFolder?: string
) {
  const target =
    selectedFolder ??
    folderAfterMailboxSwitch(
      currentFolder,
      (
        await client.fetchQuery({
          ...foldersQuery(mailboxId),
          staleTime: 30_000,
        })
      ).folders
    );

  await client.prefetchInfiniteQuery(
    conversationsQuery(mailboxId, target, "", false)
  );
}

let sanitizer: Promise<typeof import("./sanitize-email-html")> | undefined;

/**
 * The HTML sanitizer and DOMPurify, one chunk off the app's entry. The mail
 * screen's preload starts it, so the first message body need not wait.
 */
export function loadSanitizer() {
  sanitizer ??= import("./sanitize-email-html").catch((cause: unknown) => {
    sanitizer = undefined;
    throw cause;
  });

  return sanitizer;
}

/**
 * A message's sanitized HTML. Stored bodies never change, so it stays; the
 * remote token is in the key because the document's image URLs carry it,
 * and a conversation fetched in a later token window sanitizes again.
 */
export function sanitizedHtmlQuery(mailboxId: string, message: MessageDetail) {
  return queryOptions({
    queryKey: [
      "sanitized-message-html",
      mailboxId,
      message.id,
      message.remoteTokens,
    ],
    queryFn: async () =>
      (await loadSanitizer()).sanitizeEmailHtml({
        html: message.bodyHtml ?? "",
        mailboxId,
        messageId: message.id,
        attachments: message.attachments,
        remoteTokens: message.remoteTokens,
      }),
    enabled: Boolean(message.bodyHtml),
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/**
 * Sanitizes the bodies a newly fetched conversation page shows expanded (the
 * latest message and unread ones), so opening the conversation, prefetched
 * or not, finds them ready instead of a skeleton.
 */
function sanitizeAhead(
  client: QueryClient,
  mailboxId: string,
  messages: MessageDetail[],
  firstPage: boolean,
  matchId?: string
) {
  messages.forEach((message, index) => {
    const expanded =
      message.id === matchId ||
      !message.isRead ||
      (firstPage && index === messages.length - 1);

    if (expanded && message.bodyHtml) {
      void client.prefetchQuery(sanitizedHtmlQuery(mailboxId, message));
    }
  });
}

export function conversationQuery(
  mailboxId: string | undefined,
  conversationId: string | undefined,
  matchId?: string
) {
  return infiniteQueryOptions({
    queryKey: ["conversation", mailboxId, conversationId],
    initialPageParam: FIRST_PAGE,
    queryFn:
      mailboxId && conversationId
        ? async ({ client, pageParam, signal }) => {
            const page = await responseJson(
              await mailApi.api.mail.conversations[":id"].$get(
                {
                  param: { id: conversationId },
                  query: {
                    mailboxId,
                    limit: String(MESSAGE_PAGE_SIZE),
                    match: pageParam ? undefined : matchId,
                    cursor: pageParam,
                  },
                },
                { init: { signal } }
              )
            );

            sanitizeAhead(
              client,
              mailboxId,
              page.messages,
              pageParam === undefined,
              matchId
            );

            return page;
          }
        : skipToken,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    // Autosaves in another window do not broadcast mailbox changes. Recheck
    // a saved reply on return, reusing a just-completed hover prefetch.
    staleTime: (query) =>
      query.state.data?.pages[0]?.replyDraft ? 1000 : CONVERSATION_STALE_MS,
    retry: retryServerErrors,
  });
}

/**
 * Loads a conversation the person is about to open, with the sanitized
 * bodies it opens with. A fetch sanitizes them as it lands; a conversation
 * already cached (realtime updates bring new messages without a fetch) has
 * them sanitized here. Sanitizing is local: it sends no request.
 */
export async function prefetchConversation(
  client: QueryClient,
  mailboxId: string,
  conversationId: string,
  matchId?: string
) {
  const query = conversationQuery(mailboxId, conversationId, matchId);
  const cached = client.getQueryData(query.queryKey);

  const missing =
    matchId &&
    cached &&
    !cached.pages.some((page) =>
      page.messages.some((message) => message.id === matchId)
    );

  await client.prefetchInfiniteQuery(
    missing ? { ...query, staleTime: 0 } : query
  );
  const latestPage = client.getQueryData(query.queryKey)?.pages[0];

  if (latestPage) {
    sanitizeAhead(client, mailboxId, latestPage.messages, true, matchId);
  }
}

/** A mailbox's blocked senders, its own and the workspace's. */
export function blockedSendersQuery(mailboxId: string) {
  return queryOptions({
    queryKey: ["blocked-senders", mailboxId],
    queryFn: async ({ signal }) =>
      responseJson(
        await mailApi.api.mail.mailboxes[":id"]["blocked-senders"].$get(
          { param: { id: mailboxId } },
          { init: { signal } }
        )
      ),
  });
}

export function mailboxRulesQuery(mailboxId: string) {
  return queryOptions({
    queryKey: ["mailbox-rules", mailboxId],
    queryFn: async () =>
      responseJson(
        await mailApi.api.mail.mailboxes[":id"].rules.$get({
          param: { id: mailboxId },
        })
      ),
  });
}

export function mailboxAiQuery(mailboxId: string) {
  return queryOptions({
    queryKey: ["mailbox-ai", mailboxId],
    queryFn: async () =>
      responseJson(
        await mailApi.api.mail.mailboxes[":id"].ai.$get({
          param: { id: mailboxId },
        })
      ),
  });
}

/** Loads every tab of a mailbox's "Folders & AI sorting" dialog, so none waits when picked. */
export function prefetchMailboxOrganization(
  client: QueryClient,
  mailboxId: string
) {
  void client.prefetchQuery(blockedSendersQuery(mailboxId));
  void client.prefetchQuery(mailboxRulesQuery(mailboxId));
  void client.prefetchQuery(mailboxAiQuery(mailboxId));
}
