import { responseJson } from "@open-workspace/core/ui";
import { queryOptions } from "@tanstack/react-query";

import { mailApi } from "../lib/mail-api";

/**
 * The queries mail's settings and administration sections open with,
 * shared by the screens and by the prefetch their links start (see
 * client.tsx). Kept free of UI imports so the app's entry stays small.
 */

export const pushConfigQuery = queryOptions({
  queryKey: ["push-config"],
  queryFn: async () =>
    responseJson(await mailApi.api.notifications.config.$get()),
  staleTime: 60_000,
});

export const notificationPreferencesQuery = queryOptions({
  queryKey: ["notification-preferences"],
  queryFn: async () =>
    responseJson(await mailApi.api.notifications.preferences.$get()),
});

export const signatureQuery = queryOptions({
  queryKey: ["signature"],
  queryFn: async () => responseJson(await mailApi.api.mail.signature.$get()),
});

export function autoReplyQuery(mailboxId: string) {
  return queryOptions({
    queryKey: ["auto-reply", mailboxId],
    queryFn: async () =>
      responseJson(
        await mailApi.api.mail.mailboxes[":id"]["auto-reply"].$get({
          param: { id: mailboxId },
        })
      ),
  });
}

export const autoReplyMailboxesQuery = queryOptions({
  queryKey: ["auto-reply-mailboxes"],
  queryFn: async () =>
    responseJson(await mailApi.api.mail["auto-replies"].$get()),
});

export const adminBlockedSendersQuery = queryOptions({
  queryKey: ["admin-blocked-senders"],
  queryFn: async () =>
    responseJson(await mailApi.api.admin["blocked-senders"].$get()),
});

export const mailArchiveQuery = queryOptions({
  queryKey: ["admin-mail-archive"],
  queryFn: async () => responseJson(await mailApi.api.mail.archive.$get()),
});
