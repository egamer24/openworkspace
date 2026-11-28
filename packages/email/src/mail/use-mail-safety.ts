import { responseJson } from "@open-workspace/core/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { mailApi } from "../lib/mail-api";
import { blockedSendersQuery } from "./mail-queries";
import { applyMailboxChange } from "./mail-query-cache";

const blockedKey = (mailboxId: string) =>
  blockedSendersQuery(mailboxId).queryKey;

function useMailboxRefresh() {
  const client = useQueryClient();

  return (mailboxId: string) => {
    applyMailboxChange(client, mailboxId);
    void client.invalidateQueries({ queryKey: blockedKey(mailboxId) });
    void client.invalidateQueries({
      queryKey: ["recipient-suggestions", mailboxId],
    });
  };
}

export function useUnsubscribe() {
  const refresh = useMailboxRefresh();

  return useMutation({
    mutationFn: async (input: {
      mailboxId: string;
      messageId: string;
      method: "auto" | "link";
    }) =>
      responseJson(
        await mailApi.api.mail.messages[":id"].unsubscribe.$post({
          param: { id: input.messageId },
          query: { mailboxId: input.mailboxId },
          json: { method: input.method },
        })
      ),
    onSuccess: (_result, { mailboxId }) => refresh(mailboxId),
  });
}

export function useReportMessage() {
  const refresh = useMailboxRefresh();

  return useMutation({
    mutationFn: async (input: { mailboxId: string; messageId: string }) =>
      responseJson(
        await mailApi.api.mail.messages[":id"].report.$post({
          param: { id: input.messageId },
          query: { mailboxId: input.mailboxId },
        })
      ),
    onSuccess: (_result, { mailboxId }) => refresh(mailboxId),
  });
}

export function undoSpamDecision(mailboxId: string, undoId: string) {
  return mailApi.api.mail.conversations["undo-spam"]
    .$post({ query: { mailboxId }, json: { undoId } })
    .then(responseJson);
}

export function useUndoSpamDecision() {
  const refresh = useMailboxRefresh();

  return useMutation({
    mutationFn: ({
      mailboxId,
      undoId,
    }: {
      mailboxId: string;
      undoId: string;
    }) => undoSpamDecision(mailboxId, undoId),
    onError: (error) => toast.error(error.message),
    onSuccess: (_result, { mailboxId }) => refresh(mailboxId),
  });
}

export function useBlockedSenders(mailboxId: string, enabled: boolean) {
  return useQuery({ ...blockedSendersQuery(mailboxId), enabled });
}

export function useBlockSender() {
  const refresh = useMailboxRefresh();

  return useMutation({
    mutationFn: async (input: {
      mailboxId: string;
      pattern: string;
      moveExisting: boolean;
    }) =>
      responseJson(
        await mailApi.api.mail.mailboxes[":id"]["blocked-senders"].$post({
          param: { id: input.mailboxId },
          json: { pattern: input.pattern, moveExisting: input.moveExisting },
        })
      ),
    onSuccess: (_result, { mailboxId }) => refresh(mailboxId),
  });
}

export function useUnblockSender() {
  const refresh = useMailboxRefresh();

  return useMutation({
    mutationFn: async (input: { mailboxId: string; pattern: string }) =>
      responseJson(
        await mailApi.api.mail.mailboxes[":id"]["blocked-senders"].$delete({
          param: { id: input.mailboxId },
          query: { pattern: input.pattern },
        })
      ),
    onSuccess: (_result, { mailboxId }) => refresh(mailboxId),
  });
}

export function useTrustSender() {
  const refresh = useMailboxRefresh();

  return useMutation({
    mutationFn: async (input: {
      mailboxId: string;
      address: string;
      trusted: boolean;
    }) =>
      responseJson(
        await mailApi.api.mail.mailboxes[":id"]["trusted-senders"].$put({
          param: { id: input.mailboxId },
          json: { address: input.address, trusted: input.trusted },
        })
      ),
    onSuccess: (_result, { mailboxId }) => refresh(mailboxId),
  });
}
