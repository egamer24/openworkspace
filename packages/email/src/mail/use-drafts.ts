import { responseJson } from "@open-workspace/core/ui";
import type { SuccessfulResponse } from "@open-workspace/core/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { InfiniteData, QueryClient } from "@tanstack/react-query";

import { DRAFTS_FOLDER_ID } from "../../shared/folder-order";
import { mailApi } from "../lib/mail-api";
import { conversationQuery } from "./mail-queries";
import { applyMailboxChange } from "./mail-query-cache";

export type SavedDraft = SuccessfulResponse<
  Awaited<ReturnType<(typeof mailApi.api.mail.drafts)[":id"]["$get"]>>
>["draft"];

/** What a composer saves: everything but the draft's identity and version. */
export type DraftContent = Omit<
  Parameters<(typeof mailApi.api.mail.drafts)[":id"]["$put"]>[0]["json"],
  "expectedVersion"
>;

/**
 * Browsers refuse a keepalive request whose body is over 64 KiB; a larger
 * draft is sent as an ordinary request, which a closing page may cut off.
 */
const KEEPALIVE_MAX_BYTES = 60_000;

/** A new draft's id, chosen by the composer so its first save can be retried. */
export function newDraftId() {
  return `drf_${crypto.randomUUID()}`;
}

export async function deleteDraft(
  mailboxId: string,
  draftId: string,
  version: number
) {
  await responseJson(
    await mailApi.api.mail.drafts[":id"].$delete({
      param: { id: draftId },
      query: { mailboxId, version: version.toString() },
    })
  );
}

/** Writes the frozen editor contents to its original mailbox and refreshes draft lists. */
export async function putDraft(
  client: QueryClient,
  mailboxId: string,
  draftId: string,
  body: DraftContent & { expectedVersion: number },
  keepalive = false
) {
  const response = await mailApi.api.mail.drafts[":id"].$put(
    { param: { id: draftId }, query: { mailboxId }, json: body },
    {
      init: {
        keepalive:
          keepalive &&
          new TextEncoder().encode(JSON.stringify(body)).byteLength <
            KEEPALIVE_MAX_BYTES,
      },
    }
  );

  const { draft } = await responseJson(response);

  if (draft.kind === "reply" && draft.conversationId) {
    const key = conversationQuery(mailboxId, draft.conversationId).queryKey;
    client.setQueryData(
      key,
      (data) =>
        data && {
          ...data,
          pages: data.pages.map((page, index) =>
            index === 0 ? { ...page, replyDraft: draft } : page
          ),
        }
    );
  }

  void client.invalidateQueries({
    queryKey: ["conversations", mailboxId, DRAFTS_FOLDER_ID],
  });

  return draft.version;
}

/** Drops drafts from what this client shows, then refreshes the mailbox. */
export function forgetDrafts(
  client: QueryClient,
  mailboxId: string,
  draftIds: readonly string[]
) {
  client.setQueriesData<InfiniteData<{ replyDraft: SavedDraft | null }>>(
    { queryKey: ["conversation", mailboxId] },
    (data) => {
      const draft = data?.pages[0]?.replyDraft;

      if (!data || !draft || !draftIds.includes(draft.id)) return undefined;

      return {
        ...data,
        pages: data.pages.map((page, index) =>
          index === 0 ? { ...page, replyDraft: null } : page
        ),
      };
    }
  );
  applyMailboxChange(client, mailboxId);
}

/** Deletes drafts, e.g. those selected in Drafts. */
export function useDiscardDrafts() {
  const client = useQueryClient();

  return useMutation({
    mutationFn: async ({
      mailboxId,
      drafts,
    }: {
      mailboxId: string;
      drafts: Pick<SavedDraft, "id" | "version">[];
    }) =>
      responseJson(
        await mailApi.api.mail.drafts.discard.$post({
          query: { mailboxId },
          json: { drafts },
        })
      ),
    onSuccess: ({ discarded }, { mailboxId }) =>
      forgetDrafts(client, mailboxId, discarded),
  });
}

/** Deletes one draft, e.g. a conversation's reply draft being replaced. */
export function useDiscardDraft() {
  const client = useQueryClient();

  return async (mailboxId: string, draftId: string, version: number) => {
    await deleteDraft(mailboxId, draftId, version);
    forgetDrafts(client, mailboxId, [draftId]);
  };
}

/** The source can move between conversations after a forward was saved. */
async function findDraftSource(
  mailboxId: string,
  draft: Pick<SavedDraft, "sourceEmailId">,
  signal: AbortSignal
) {
  if (!draft.sourceEmailId) return undefined;

  const response = await mailApi.api.mail.messages[":id"][
    "forward-source"
  ].$get(
    {
      param: { id: draft.sourceEmailId },
      query: { mailboxId },
    },
    { init: { signal } }
  );

  if (response.status === 404) return undefined;

  return (await responseJson(response)).message;
}

export type ForwardSource = NonNullable<
  Awaited<ReturnType<typeof findDraftSource>>
>;

/** Read a fresh revision on each opening. A forwarded draft also needs its source message. */
export async function loadComposerDraft(
  mailboxId: string,
  id: string,
  signal: AbortSignal
) {
  const response = await mailApi.api.mail.drafts[":id"].$get(
    { param: { id }, query: { mailboxId } },
    { init: { signal } }
  );

  if (response.status === 404) return null;
  const { draft } = await responseJson(response);

  if (draft.kind !== "forward") return { draft };
  const forwarded = await findDraftSource(mailboxId, draft, signal);

  if (!forwarded) {
    throw new Error("The forwarded message is no longer available");
  }

  return { draft, forwarded };
}
