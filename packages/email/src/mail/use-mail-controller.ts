import {
  ApiError,
  queryErrorBlocksContent,
  useDebouncedValue,
  useNotificationClicks,
  usePrefetchOnIntent,
} from "@open-workspace/core/ui";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { useQueryStates } from "nuqs";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";

import {
  conversationFolder,
  DRAFTS_FOLDER_ID,
} from "../../shared/folder-order";
import type { ConversationPlace } from "../../shared/mail";
import { mailPath, parseMailPath } from "../../shared/mail-path";
import {
  actionFolder,
  conversationActionsIn,
} from "./conversation-actions-model";
import { focusListAfter, rowsAround } from "./mail-focus";
import { folderAfterMailboxSwitch, folderDisplayName } from "./mail-folders";
import {
  mailboxForRoute,
  resolveMailLocation,
  routePath,
} from "./mail-location";
import type { MailRoute } from "./mail-location";
import {
  conversationsQuery as conversationList,
  foldersQuery as mailboxFolders,
  prefetchMailboxSwitch,
} from "./mail-queries";
import {
  composeDraftId,
  mailHref,
  mailSearchParams,
} from "./mail-search-params";
import type { ConversationSummary, Folder, MessageDetail } from "./types";
import { useComposerNavigation } from "./use-composer-navigation";
import { useConversationActions } from "./use-conversation-actions";
import { useConversationPosition } from "./use-conversation-position";
import { useConversationSelection } from "./use-conversation-selection";
import { loadComposerDraft, newDraftId } from "./use-drafts";
import type { ForwardSource, SavedDraft } from "./use-drafts";
import {
  useConversation,
  useConversations,
  useFolders,
  useMailboxes,
  usePrefetchConversation,
} from "./use-mail-data";

export type MailController = ReturnType<typeof useMailController>;

/** The open composer: a new message, a forward, or a reopened draft. */
type Composer = {
  /** The id its draft is saved under. */
  draftId: string;
  draft?: SavedDraft;
  forwarded?: ForwardSource;
};

/**
 * Mail state and actions shared by every mail frontend: the route-derived
 * location, list and conversation queries, selection, composer, and
 * conversation mutations. Frontends only decide how to present them.
 */
export function useMailController(route: MailRoute) {
  const { mailboxId } = route;
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [{ q: search, match: matchParam, quote }, setParams] = useQueryStates({
    q: mailSearchParams.q,
    match: mailSearchParams.match,
    quote: mailSearchParams.quote,
  });

  const matchId = matchParam ?? undefined;

  // ?compose= is React Router's: its blocker holds a Back while the composer
  // saves, which needs entries the router pushed. nuqs pushes its own and
  // follows popstate before the router restores a blocked one.
  const [searchParams, setSearchParams] = useSearchParams();
  const compose = searchParams.get("compose");
  const requestedDraftId = composeDraftId(compose);

  // The window opened here, with the message it forwards: its draft is not
  // saved yet, so it opens without loading it. Once the URL has shown it,
  // leaving it (Back, another draft) forgets it, and Forward loads it.
  const [started, setStarted] = useState<{
    draftId: string;
    forwarded?: ForwardSource;
    shown: boolean;
  } | null>(null);

  if (started) {
    const showing = started.draftId === requestedDraftId;

    if (showing && !started.shown) setStarted({ ...started, shown: true });
    else if (!showing && started.shown) setStarted(null);
  }

  /**
   * Shows the composer at ?compose=`value`, an entry of its own: Back closes
   * it. Opened on a page without one, the entry is marked: closing it goes
   * back to that page, as a modal route does, so Back then leaves the page
   * instead of repeating it.
   */
  function showComposer(value: string) {
    setSearchParams(
      (params) => {
        params.set("compose", value);

        return params;
      },
      {
        preventScrollReset: true,
        state: live.current.compose ? undefined : { composerOpened: true },
      }
    );
  }

  // The marked entry while it is the current one. A sheet's entry, which
  // nuqs pushes with a copy of its state, and a search nuqs replaces it
  // with are other entries, each with a state object of its own: those
  // close by removing ?compose= in place.
  const routerLocation = useLocation();
  const composerEntry = useRef<unknown>(null);

  useLayoutEffect(() => {
    composerEntry.current =
      routerLocation.state?.composerOpened === true
        ? window.history.state
        : null;
  }, [routerLocation]);

  function hideComposer() {
    if (
      composerEntry.current &&
      composerEntry.current === window.history.state
    ) {
      composerEntry.current = null;
      void navigate(-1);

      return;
    }

    setSearchParams(
      (params) => {
        params.delete("compose");

        return params;
      },
      { replace: true, preventScrollReset: true }
    );
  }

  // The draft of the open composer discarded from the Drafts list: the
  // window stops saving it before it closes.
  const [listDiscarded, setListDiscarded] = useState<string | null>(null);

  // Drafts this tab's composer closed (sent or discarded).
  const [closedDraftIds, setClosedDraftIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );

  // Where the screen is now, with its ?compose=, for actions that settle
  // after a render: the person may have moved on meanwhile.
  const live = useRef({ route, compose, search, mounted: true });

  useLayoutEffect(() => {
    live.current = { route, compose, search, mounted: true };

    // A save can finish after switching mailboxes unmounted this controller.
    return () => {
      live.current.mounted = false;
    };
  });

  const [unreadFilter, setUnreadFilter] = useState(false);
  const intent = usePrefetchOnIntent();
  const mailboxQuery = useMailboxes();
  const mailboxes = mailboxQuery.data?.mailboxes ?? [];

  // A /mail/:id URL loads its folders, list and conversation at once; "/"
  // needs the mailbox list to know which mailbox it means.
  const dataMailboxId = mailboxQuery.data
    ? mailboxForRoute(mailboxId, mailboxes)?.id
    : mailboxId;

  const foldersQuery = useFolders(dataMailboxId);
  const folders = foldersQuery.data?.folders;

  const location = resolveMailLocation(
    route,
    mailboxQuery.data?.mailboxes,
    folders
  );

  const {
    mailbox,
    folder,
    conversationId,
    ready: locationReady,
    canonicalPath,
  } = location;

  const unreadIn = (target: Folder) =>
    target !== DRAFTS_FOLDER_ID && unreadFilter;

  const unreadOnly = unreadIn(folder);
  const activeMailboxId = mailbox?.id;
  const currentPath = routePath(route);

  // A notification clicked while the screen is open opens its conversation
  // as a page of its own, with the open composer while the mailbox stays.
  useNotificationClicks((href: string) => {
    const target = parseMailPath(
      new URL(href, window.location.origin).pathname
    );

    if (!target) return false;
    const here = target.mailboxId === activeMailboxId;

    void navigate(
      mailHref(
        mailPath(target.mailboxId, target.folder, target.conversationId),
        { compose: here ? compose : null, q: here ? search : null }
      )
    );

    return true;
  });

  const redirectToCanonical = useEffectEvent((path: string) => {
    void navigate(mailHref(path, { compose, q: search }), { replace: true });
  });

  useEffect(() => {
    if (locationReady && canonicalPath && currentPath !== canonicalPath) {
      redirectToCanonical(canonicalPath);
    }
  }, [canonicalPath, currentPath, locationReady]);

  const canSend = Boolean(activeMailboxId && mailbox?.canSend);

  const startedHere = started !== null && started.draftId === requestedDraftId;

  // ?compose=<draft id> of a draft not open here (a reload, a Drafts row,
  // Back) loads it: a new message or forward opens in the composer, a reply
  // in its conversation. Other drafts wait in Drafts. Each opening reads it
  // again; while open, the composer is its editor.
  const draftQuery = useQuery({
    queryKey: ["draft", activeMailboxId, requestedDraftId],
    queryFn:
      activeMailboxId && requestedDraftId
        ? ({ signal }) =>
            loadComposerDraft(activeMailboxId, requestedDraftId, signal)
        : skipToken,
    enabled: canSend && !startedHere,
    staleTime: Infinity,
    gcTime: 0,
  });

  const loadedDraft = draftQuery.data;

  // A window opened here and never saved has no draft to load.
  const unsaved =
    loadedDraft === null &&
    requestedDraftId !== null &&
    compose === `new-${requestedDraftId}` &&
    !closedDraftIds.has(requestedDraftId);

  const composer: Composer | null =
    canSend && requestedDraftId
      ? startedHere
        ? { draftId: requestedDraftId, forwarded: started.forwarded }
        : loadedDraft && loadedDraft.draft.kind !== "reply"
          ? { draftId: requestedDraftId, ...loadedDraft }
          : unsaved
            ? { draftId: requestedDraftId }
            : null
      : null;

  const composerNavigation = useComposerNavigation(
    mailboxId,
    composer?.draftId
  );

  const draftSettled = useEffectEvent(() => {
    if (draftQuery.error) {
      toast.error(draftQuery.error.message || "Could not load the draft");
      hideComposer();
    } else if (mailbox && loadedDraft?.draft.kind === "reply") {
      void navigate(
        mailHref(
          mailPath(mailbox.id, folder, loadedDraft.draft.conversationId),
          {
            q: search,
          }
        ),
        { replace: true }
      );
    } else if (loadedDraft === null && !unsaved) {
      if (requestedDraftId && !closedDraftIds.has(requestedDraftId)) {
        toast.error("That draft was sent or discarded");
      }

      hideComposer();
    }
  });

  useEffect(() => {
    if (loadedDraft !== undefined || draftQuery.error) draftSettled();
  }, [loadedDraft, draftQuery.error]);

  // Typing waits for a pause; clearing the search shows the full list at once.
  const typedSearch = useDebouncedValue(search.trim(), 250);
  const debouncedSearch = search.trim() ? typedSearch : "";

  const conversationsQuery = useConversations(
    location.mailboxId,
    folder,
    debouncedSearch,
    unreadOnly
  );

  const conversationQuery = useConversation(
    location.mailboxId,
    conversationId,
    matchId
  );

  const openPlace = conversationQuery.data?.pages[0];

  // A background refresh can discover a deletion while the reader still has cached pages.
  const removed =
    Boolean(openPlace) &&
    conversationQuery.error instanceof ApiError &&
    conversationQuery.error.status === 404 &&
    !conversationQuery.isFetchNextPageError;

  const leaveDeletedConversation = useEffectEvent((id: string) =>
    closeConversation(id, true)
  );

  useEffect(() => {
    if (removed && conversationId) leaveDeletedConversation(conversationId);
  }, [removed, conversationId]);

  // Where the open conversation is: its actions are offered for that
  // folder and act in it, whichever list it was opened from (Drafts, a
  // view a teammate's move left behind).
  const openFolder = openPlace ? conversationFolder(openPlace) : folder;

  const conversationActions = useConversationActions({
    mailboxId: mailbox?.id,
    folderId: openFolder,
    follow: (places) => followChange(places),
  });

  const conversations =
    conversationsQuery.data?.pages.flatMap((page) => page.conversations) ?? [];

  // The rows shown now, for focus after an action takes some away.
  const listed = useRef(conversations);

  useLayoutEffect(() => {
    listed.current = conversations;
  });

  // Until the mailbox and folder are confirmed, a failed request may only
  // mean the URL is stale, which the canonical redirect fixes.
  const blockingQuery = [mailboxQuery, mailbox && foldersQuery].find(
    (query) => query && queryErrorBlocksContent(query)
  );

  const queryError = locationReady ? conversationsQuery.error : null;

  // Only keep confirmed rows of this query after a transient refresh failure.
  const refreshError =
    !blockingQuery &&
    conversations.length > 0 &&
    !conversationsQuery.isPlaceholderData &&
    !(queryError instanceof ApiError && queryError.status < 500)
      ? queryError?.message
      : undefined;

  const listError =
    blockingQuery?.error?.message ??
    (refreshError ? undefined : queryError?.message);

  const conversationPages = conversationQuery.data?.pages;

  const head = conversationPages?.[0];
  const pin = head?.pinnedMessageId;

  const threadMessages = (conversationPages ?? [])
    .toReversed()
    .flatMap((page) =>
      page === head && pin
        ? page.messages.filter((message) => message.id !== pin)
        : page.messages
    );

  // Once paging reaches the hit, it takes its normal place in the thread.
  const pinned =
    pin &&
    pin === matchId &&
    !threadMessages.some((message) => message.id === pin)
      ? head.messages[0]
      : undefined;

  const conversationMessages = pinned
    ? [pinned, ...threadMessages]
    : threadMessages;

  const conversation = conversationPages?.[0];
  const prefetchConversation = usePrefetchConversation();

  const listedRow = (id: string) =>
    conversations.find((item) => item.conversationId === id);

  // With a conversation open, the previous and next one load in the
  // background, so stepping through the list does not wait.
  const listScope = `${activeMailboxId ?? ""}\0${folder}\0${debouncedSearch}\0${unreadOnly}`;

  const position = useConversationPosition(
    conversations,
    conversationId,
    unreadOnly && !conversationsQuery.isPlaceholderData ? listScope : null
  );

  const { next: nextRow, previous: previousRow } = position;

  const prefetchNeighbours = useEffectEvent(() => {
    for (const row of [nextRow, previousRow]) {
      if (row && row.draftId !== row.conversationId) {
        prefetchConversation(
          location.mailboxId,
          row.conversationId,
          row.searchMatch?.id
        );
      }
    }
  });

  useEffect(() => {
    if (!conversation || (!nextRow && !previousRow)) return;
    const timer = setTimeout(prefetchNeighbours, 150);

    return () => clearTimeout(timer);
  }, [conversation, nextRow, previousRow]);
  const folderName = folderDisplayName(folder, folders);
  const activeFolder = folders?.find((item) => item.id === folder);

  const selection = useConversationSelection({
    scope: listScope,
    mailboxId: activeMailboxId,
    folderId: folder,
    conversations,
    follow: (places) => followChange(places),
    // A composer open on a draft discarded from the list closes with it.
    onDraftsDiscarded: (draftIds) => {
      if (composer && draftIds.includes(composer.draftId)) {
        setListDiscarded(composer.draftId);
      }
    },
  });

  const moreConversationsExist = Boolean(
    conversationsQuery.data?.pages.at(-1)?.nextCursor
  );

  const displayedConversationCount =
    debouncedSearch || unreadOnly
      ? `${conversations.length}${moreConversationsExist ? "+" : ""}`
      : String(activeFolder?.totalCount ?? conversations.length);

  /** `path` with the open composer, which stays open across this mailbox's pages. */
  function withComposer(path: string) {
    return mailHref(path, {
      compose: live.current.compose,
      q: live.current.search,
    });
  }

  /**
   * A folder's list, of this mailbox or another (whose composer closes as
   * the page changes); `replace` takes the current entry's place, e.g. the
   * one an open mailbox sheet added.
   */
  function openList(targetMailboxId: string, target: Folder, replace = false) {
    const path = mailPath(targetMailboxId, target);

    if (targetMailboxId === mailbox?.id) {
      void navigate(withComposer(path), { replace });

      return;
    }

    // What it was picked from can go as the other mailbox loads (the
    // phone's dock switcher, and its sheet, while no mailbox is known):
    // the list takes focus.
    focusListAfter([]);
    void navigate(path, { replace });
  }

  /**
   * Opens a conversation (in `target`, else this folder): from the list as
   * an entry of its own, so Back returns to the list; `replace` in the place
   * of an open one (Next and Previous, a thread its mail rejoined, a
   * detached reply's), so stepping through the list doesn't pile up
   * entries, or of the list it closed to.
   */
  function showConversation(
    id: string,
    history: "push" | "replace",
    target: Folder = folder,
    match?: ConversationSummary["searchMatch"]
  ) {
    const current = live.current.route;

    if (!current.mailboxId) return;

    // Cached without the hit (opened before, or from another list), it
    // loads the page with it.
    if (match) prefetchConversation(current.mailboxId, id, match.id);

    void navigate(
      mailHref(mailPath(current.mailboxId, target, id), {
        compose: live.current.compose,
        q: live.current.search,
        match: match?.id,
        quote: Boolean(match?.quoted),
      }),
      { replace: history === "replace" }
    );
  }

  /**
   * Opens the conversation after the open one, which ends the loaded list:
   * its next page loads first (a phone's reader hides the list and its
   * "Load older" button). Nothing opens if the person moved on meanwhile.
   */
  async function openNextAfterLoading() {
    const actedOn = conversationId;
    const loaded = await conversationsQuery.fetchNextPage();

    const list = loaded.data?.pages.flatMap((page) => page.conversations) ?? [];

    const index = list.findIndex((item) => item.conversationId === actedOn);
    const next = list[index === -1 ? position.nextIndex(list) : index + 1];

    if (!next || live.current.route.conversationId !== actedOn) {
      return;
    }

    if (next.draftId === next.conversationId) showComposer(next.conversationId);
    else {
      showConversation(
        next.conversationId,
        "replace",
        folder,
        next.searchMatch
      );
    }
  }

  async function openCompose(forwarded?: MessageDetail) {
    if (!mailbox?.canSend) return;
    const previous = live.current.compose;
    const ready = composerNavigation.canReplaceWindow();

    if (
      ready !== true &&
      (!(await ready) ||
        !live.current.mounted ||
        live.current.compose !== previous ||
        live.current.route.mailboxId !== mailbox.id)
    ) {
      return;
    }

    const draftId = newDraftId();
    setStarted({ draftId, forwarded, shown: false });
    showComposer(`new-${draftId}`);
  }

  /** `ended` when the composer's draft was sent or discarded; closed, it stays in Drafts to open again. */
  function closeComposer(ended = false) {
    if (ended && composer) {
      const { draftId } = composer;
      setClosedDraftIds((ids) => new Set(ids).add(draftId));
    }

    composerNavigation.register("new", null);
    hideComposer();
  }

  /**
   * Back to the list the open conversation is in, as a new entry (Back
   * opens it again), or, `replace`, in its place, for one that left it.
   * Reads where the screen is now: a mutation can settle after the person
   * moved to another folder, and the captured `folder` would drag them
   * back. Given the conversation an action was on, closes only that one,
   * never one the person opened while it ran. Focus, which was in the
   * reader, goes to the first of `focus`'s rows listed (by default the one
   * that was open), else the list.
   */
  function closeConversation(
    actedOn?: string | null,
    replace = false,
    focus?: readonly string[]
  ) {
    const current = live.current.route;

    if (!current.mailboxId || !current.conversationId) return;

    if (actedOn !== undefined && current.conversationId !== actedOn) return;
    focusListAfter(focus ?? [current.conversationId]);
    void navigate(withComposer(mailPath(current.mailboxId, current.folder)), {
      replace,
    });
  }

  /**
   * The one way the view follows this person's own change of
   * conversations (`places`, as the server says where they went): the open
   * one, if it left where it was listed, closes; or, when its mail went
   * into another conversation (out of Spam, rejoining a thread), that one
   * takes its place. Reads where the screen is now, so one opened meanwhile
   * stays open.
   */
  function followOwnChange(places: readonly ConversationPlace[]) {
    // Answered after switching mailboxes: that screen is gone.
    if (!live.current.mounted) return;

    const open = live.current.route.conversationId;
    const place = places.find((item) => item.from === open && item.left);

    if (!open || !place) return;

    if (place.folder && place.conversationId !== place.from) {
      showConversation(place.conversationId, "replace", place.folder);
    } else {
      // Focus goes on to the next row that stays, as it would in the list.
      const leaving = new Set(
        places.flatMap((item) => (item.left ? [item.from] : []))
      );

      closeConversation(open, true, rowsAround(listed.current, leaving));
    }
  }

  /** Whether the person is still on the list `route` showed, with no conversation open. */
  function stillOnList(list: MailRoute) {
    const now = live.current.route;

    return (
      live.current.mounted &&
      !now.conversationId &&
      now.mailboxId === list.mailboxId &&
      // A list's path names Inbox by leaving the folder out.
      (now.folder ?? "inbox") === (list.folder ?? "inbox")
    );
  }

  /**
   * Follows an own change before the server answers, as `followOwnChange`
   * would with the places it is expected to answer: the open conversation
   * closes at once. The returned function follows the answer where it
   * differs, while the person is still on the list it closed to: a failed
   * change, or one that left the conversation where it was, opens it
   * again; mail that rejoined a thread opens that thread.
   */
  function followChange(expected: readonly ConversationPlace[]) {
    const { route: before } = live.current;
    const open = before.conversationId;
    const closing = expected.some((item) => item.from === open && item.left);

    if (!open || !closing) {
      return (actual: readonly ConversationPlace[] | null) => {
        if (actual) followOwnChange(actual);
      };
    }

    followOwnChange(expected);

    return (actual: readonly ConversationPlace[] | null) => {
      if (!stillOnList(before)) return;
      const place = actual?.find((item) => item.from === open);

      if (!actual || place?.left === false) {
        showConversation(open, "replace", before.folder);
      } else if (place?.folder && place.conversationId !== open) {
        showConversation(place.conversationId, "replace", place.folder);
      }
    };
  }

  /** Moves the open conversation, with Undo. */
  function mutateConversation(
    input: {
      mailboxState?: "active" | "archive" | "trash";
      folderId?: string | null;
    },
    successMessage: string
  ) {
    if (!conversationId) return;
    void conversationActions.apply(
      [conversationId],
      { type: "update", update: input },
      {
        done: () => successMessage,
        unchanged: "Conversation was not changed because its folder changed.",
      },
      { undoable: true }
    );
  }

  function deleteConversationPermanently() {
    if (!conversationId) return;
    void conversationActions.apply(
      [conversationId],
      { type: "delete_permanently" },
      {
        done: () => "Conversation deleted permanently",
        unchanged: "Conversation was not deleted because its folder changed.",
      }
    );
  }

  function changeConversationRead(isRead: boolean) {
    if (!conversationId) return Promise.resolve(null);

    return conversationActions.apply(
      [conversationId],
      { type: "read", isRead },
      { unchanged: "Conversation no longer contains incoming messages." }
    );
  }

  // Marked unread, the conversation is left for the list at once, as it
  // would be read again if it stayed open: a new entry, so Back opens it.
  // It opens again if the change fails while the list is still on screen.
  function markConversationUnread() {
    const actedOn = conversationId;
    const { route: before } = live.current;

    if (!actedOn) return;
    closeConversation(actedOn);
    void changeConversationRead(false).then((result) => {
      if (result === null && stillOnList(before)) {
        showConversation(actedOn, "replace", before.folder);
      }
    });
  }

  return {
    mailboxQuery,
    foldersQuery,
    conversationsQuery,
    conversationQuery,
    mailboxes,
    mailbox,
    folders,
    folder,
    folderName,
    activeFolder,
    conversationId,
    conversations,
    conversation,
    conversationMessages,
    matchId,
    matchQuoted: quote,
    pinnedId: pinned?.id,
    position,
    displayedConversationCount,
    selection,
    search,
    debouncedSearch,
    unreadOnly,
    registerComposerLeaveCheck: composerNavigation.register,
    composer,
    composerDiscarded: composer !== null && composer.draftId === listDiscarded,
    listLoading: !listError && conversationsQuery.isPending,
    /** The list shown is the previous one while this one loads. */
    listStale:
      search.trim() !== debouncedSearch || conversationsQuery.isPlaceholderData,
    listError,
    refreshError,
    retryList() {
      void (blockingQuery
        ? blockingQuery.refetch()
        : conversationsQuery.isFetchNextPageError
          ? conversationsQuery.fetchNextPage()
          : conversationsQuery.refetch());
    },
    setSearch(value: string) {
      void setParams({ q: value });
      selection.exit();
    },
    toggleUnreadOnly() {
      selection.exit();
      setUnreadFilter((current) => !current);
    },
    selectFolder(next: Folder) {
      if (!mailbox) return;
      selection.exit();
      openList(mailbox.id, next);
    },
    /**
     * The one way to another mailbox, from the sidebar, the rail or the
     * phone's sheet: the folder open here when it has one too, else its
     * Inbox. `replace` swaps the current history entry (the sheet's).
     */
    switchMailbox(id: string, replace = false) {
      selection.exit();
      const known = queryClient.getQueryData(mailboxFolders(id).queryKey);
      // A cold switch follows the URL immediately. resolveMailLocation checks
      // the requested folder when its list arrives, just as for a direct link.
      openList(
        id,
        known ? folderAfterMailboxSwitch(folder, known.folders) : folder,
        replace
      );
    },
    /**
     * A folder of any mailbox, e.g. from an expanded mailbox in the sidebar;
     * `replace` swaps the current history entry instead of adding one.
     */
    openFolder(nextMailboxId: string, next: Folder, replace = false) {
      selection.exit();
      openList(nextMailboxId, next, replace);
    },
    listIntent(targetMailboxId: string | undefined, next?: Folder) {
      if (!targetMailboxId) return intent(undefined);

      return intent((client) => {
        if (targetMailboxId !== activeMailboxId) {
          return prefetchMailboxSwitch(client, targetMailboxId, folder, next);
        }

        const target = next ?? folder;

        return client.prefetchInfiniteQuery(
          conversationList(
            targetMailboxId,
            target,
            debouncedSearch,
            unreadIn(target)
          )
        );
      });
    },
    /** Starts loading a conversation the person is likely to open next. */
    prefetchConversation(id: string) {
      const row = listedRow(id);

      if (row?.draftId !== id) {
        prefetchConversation(location.mailboxId, id, row?.searchMatch?.id);
      }
    },
    /**
     * Opens a conversation, or a draft's composer: from the list as an entry
     * of its own; `replace` in the place of the one open (Next, Previous).
     */
    openConversation(
      id: string,
      history: "push" | "replace" = "push",
      folderOverride?: Folder
    ) {
      const row = listedRow(id);

      if (row?.draftId === id) showComposer(id);
      else {
        showConversation(
          id,
          history,
          folderOverride,
          folderOverride ? undefined : row?.searchMatch
        );
      }
    },
    openNextAfterLoading: () => void openNextAfterLoading(),
    // The one open when they settle: sender actions close it.
    closeConversation: () => closeConversation(),
    followOwnChange,
    followChange,
    openAdministration() {
      void navigate("/admin");
    },
    openSettings() {
      void navigate("/settings");
    },
    openCompose: () => openCompose(),
    openForward: (message: MessageDetail) => openCompose(message),
    closeComposer,
    archive: () =>
      mutateConversation({ mailboxState: "archive" }, "Conversation archived"),
    restore: () =>
      mutateConversation({ mailboxState: "active" }, "Conversation restored"),
    trash: () =>
      mutateConversation(
        { mailboxState: "trash" },
        "Conversation moved to Trash"
      ),
    /** Moves the open conversation to a custom folder, or back to Inbox with null. */
    moveToFolder: (target: { id: string | null; name: string }) =>
      mutateConversation(
        { mailboxState: "active", folderId: target.id },
        `Moved to ${target.name}`
      ),
    /** Report spam of the open conversation's received mail. */
    reportSpam() {
      if (!conversationId) return;
      void conversationActions.apply(
        [conversationId],
        { type: "report" },
        {
          done: () => "Reported as spam",
          unchanged: "There was no mail to report here any more",
        },
        { undoable: true }
      );
    },
    /** Not spam for the open conversation's received mail: it also trusts the senders and teaches the classifier. */
    notSpam() {
      if (!conversationId) return;
      void conversationActions.apply(
        [conversationId],
        { type: "not_spam" },
        {
          done: () =>
            "Moved to Inbox. Its senders' mail won't be treated as spam.",
          rejoined:
            "Moved back to its conversation. Its senders' mail won't be treated as spam.",
          unchanged: "It isn't in Spam any more",
        },
        { undoable: true }
      );
    },
    /** Reporting spam fits received mail in the Inbox or Archive. */
    canReport: Boolean(
      conversation && conversationActionsIn(actionFolder(openFolder)).report
    ),
    /** The folder the open conversation is in, which its actions act in. */
    openConversationFolder: openFolder,
    /** Only from Trash, and only for people who can send from the mailbox. */
    deletePermanently:
      conversation?.mailboxState === "trash" && mailbox?.canSend
        ? deleteConversationPermanently
        : undefined,
    markRead:
      (conversation?.unreadCount ?? 0) > 0
        ? () => void changeConversationRead(true)
        : undefined,
    markUnread: conversation?.hasIncoming ? markConversationUnread : undefined,
  };
}
