import type { QueryClient } from "@tanstack/react-query";

import { parseMailPath } from "../../shared/mail-path";
import { autoReplyQuery } from "../settings/settings-queries";
import {
  conversationQuery,
  conversationsQuery,
  foldersQuery,
  mailboxesQuery,
} from "./mail-queries";

/**
 * Starts what the mail screen at this URL loads first, while its code is
 * still on the way: the mailbox list and, for a /mail/:id/:folder?/:conversationId? path, that mailbox's
 * folders, the first page of the folder's list and the open conversation;
 * for "/", the first mailbox's once the list names it. The screen's own
 * queries pick these up by key.
 */
export function prefetchMail({
  queryClient,
  pathname,
}: {
  queryClient: QueryClient;
  pathname: string;
}) {
  const route = parseMailPath(pathname);

  if (pathname !== "/" && !route) return;
  const folder = route?.folder ?? "inbox";

  const params = new URLSearchParams(
    pathname === window.location.pathname ? window.location.search : ""
  );

  const start = (mailboxId: string, conversationId: string | null) => {
    void queryClient.prefetchQuery(foldersQuery(mailboxId));
    void queryClient.prefetchInfiniteQuery(
      conversationsQuery(
        mailboxId,
        folder,
        params.get("q")?.trim() ?? "",
        false
      )
    );

    if (conversationId) {
      void queryClient.prefetchInfiniteQuery(
        conversationQuery(
          mailboxId,
          conversationId,
          params.get("match") ?? undefined
        )
      );
    }
  };

  const mailboxes = queryClient.fetchQuery(mailboxesQuery());

  if (route) start(route.mailboxId, route.conversationId);

  void mailboxes.then(
    (data) => {
      const mailbox = route
        ? data.mailboxes.find((box) => box.id === route.mailboxId)
        : data.mailboxes[0];

      if (!mailbox) return;

      if (!route) start(mailbox.id, null);

      if (mailbox.kind === "personal") {
        void queryClient.prefetchQuery({
          ...autoReplyQuery(mailbox.id),
          staleTime: 60_000,
        });
      }
    },
    (error) => console.warn("Mail prefetch failed", error)
  );
}
