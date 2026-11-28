import { ApiError } from "@open-workspace/core/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { toast } from "sonner";

import { composerBodyLimitError } from "../../shared/mail";
import type { ComposerSession } from "./composer-session";
import { applyMailboxChange } from "./mail-query-cache";
import { deleteDraft, forgetDrafts, putDraft } from "./use-drafts";
import type { DraftContent, SavedDraft } from "./use-drafts";

const CONFLICT_MESSAGE =
  "This draft changed in another window. Copy your edits or discard this copy.";

const AUTOSAVE_DELAY_MS = 2000;

/**
 * Saves a composer as a draft about two seconds after it stops changing, at
 * once when it unmounts while still editing (closing, switching mailbox,
 * leaving the conversation), and with `keepalive` when the page is hidden or
 * goes away (closing the tab, reloading, locking the screen). While a change
 * is unsaved or the last save failed, leaving the page asks first. Saves
 * carry the version they were based on, so a second window on the same draft
 * gets a conflict instead of overwriting it; after one, this composer stops
 * saving.
 */
export function useDraftAutosave({
  mailboxId,
  session,
  draftId,
  restored,
  content,
  current,
  blank,
  editing,
  onSaved,
}: {
  mailboxId: string;
  /** Kept from discarding its uploads on close while a draft holds them. */
  session: ComposerSession;
  draftId: string;
  /** The draft this composer reopened. */
  restored?: Pick<SavedDraft, "version">;
  /** What the composer holds as of its last reported change; a change starts the timer. */
  content: DraftContent;
  /**
   * What the composer holds right now, read when saving: the editor reports
   * changes after a short pause, so `content` can be behind it.
   */
  current: () => DraftContent;
  /**
   * Nothing worth keeping (an untouched composer, or one holding only the
   * signature it opened with): it creates no draft.
   */
  blank: (content: DraftContent) => boolean;
  /** True while the composer is editable and permitted to save. */
  editing: boolean;
  /** The draft was first saved: it now exists under `draftId`. */
  onSaved?: (draftId: string) => void;
}) {
  const client = useQueryClient();
  const key = JSON.stringify(content);

  const uncertain = useRef<DraftContent | null>(null);

  const saved = useRef({
    key,
    version: restored?.version ?? 0,
    stopped: false,
    discarding: false,
    submittedContent: "",
    failed: false,
    /** The last save started; saves of a draft run one after another. */
    lastSave: Promise.resolve(),
  });

  // Saves read this render's values; the timer, page events and unmount run later.
  const latest = useRef({
    mailboxId,
    content,
    current,
    key,
    blank,
    editing,
    onSaved,
  });

  useLayoutEffect(() => {
    latest.current = {
      mailboxId,
      content,
      current,
      key,
      blank,
      editing,
      onSaved,
    };
  });

  // Replay a write with an unknown outcome before using its version for the
  // next edit, send or discard. A genuinely different revision still conflicts.
  const persist = useCallback(
    async (json: DraftContent, keepalive: boolean) => {
      const state = saved.current;

      async function write(attempt: DraftContent) {
        const created = state.version === 0;
        uncertain.current = attempt;
        state.version = await putDraft(
          client,
          mailboxId,
          draftId,
          {
            ...attempt,
            expectedVersion: state.version,
          },
          keepalive
        );
        uncertain.current = null;

        if (created) latest.current.onSaved?.(draftId);
      }

      try {
        const previous = uncertain.current;

        if (previous) await write(previous);

        if (!previous || JSON.stringify(previous) !== JSON.stringify(json)) {
          await write(json);
        }

        state.failed = false;
      } catch (error) {
        state.key = "";
        state.failed = true;

        if (error instanceof ApiError && error.status < 500) {
          uncertain.current = null;

          if (error.code === "DRAFT_CHANGED") state.stopped = true;
        }

        throw error;
      }
    },
    [client, draftId, mailboxId]
  );

  // Saves of this draft run one at a time, in order (`scope`): each reads
  // the version the one before it returned.
  const { mutateAsync: autosave } = useMutation({
    mutationKey: ["draft", draftId],
    scope: { id: `draft:${draftId}` },
    // Offline, a save fails and says so rather than waiting unseen.
    networkMode: "always",
    mutationFn: async ({
      json,
      keepalive,
    }: {
      json: DraftContent;
      keepalive: boolean;
    }) => {
      if (!saved.current.stopped) await persist(json, keepalive);
    },
    onError: (error) =>
      toast.error(
        saved.current.stopped
          ? "This draft was changed in another window, so it is no longer saved here"
          : error instanceof ApiError
            ? error.message
            : "Could not save the draft"
      ),
  });

  const saving = useCallback(
    () => client.isMutating({ mutationKey: ["draft", draftId] }) > 0,
    [client, draftId]
  );

  const save = useCallback(
    (keepalive = false, closing = false) => {
      const state = saved.current;
      const { blank: isBlank } = latest.current;
      const json = latest.current.current();
      // Unmount can follow upload completion before the editor reports its new
      // contents. Keep the files this write will copy until the Worker has them.
      session.setRetainUploads(
        Boolean(json.attachments?.length) && !state.stopped && !state.discarding
      );
      const jsonKey = JSON.stringify(json);

      const { phase } = session.getSnapshot();

      // Closing cancels preflight before a POST can start. Once submitting,
      // only the delivery result can decide whether this draft should exist.
      const canSave =
        (latest.current.editing && phase === "editing") ||
        (closing && phase === "preflighting");

      if (
        !canSave ||
        state.stopped ||
        state.discarding ||
        (session.hasUnconfirmedSubmission() &&
          jsonKey === state.submittedContent) ||
        jsonKey === state.key ||
        (!state.version && !saving() && !uncertain.current && isBlank(json))
      ) {
        return;
      }

      const limitError = composerBodyLimitError(json);

      if (limitError) return limitError;

      // Preflight waits for this save before it reads the version to send.
      state.key = jsonKey;
      state.lastSave = autosave({ json, keepalive }).catch(() => {});
    },
    [autosave, saving, session]
  );

  useEffect(() => {
    if (!editing || key === saved.current.key) return;
    const timer = setTimeout(() => save(), AUTOSAVE_DELAY_MS);

    return () => clearTimeout(timer);
  }, [key, editing, save]);

  // The page going away or out of sight saves what the timer had not yet.
  useEffect(() => {
    function saveNow() {
      if (latest.current.editing) save(true);
    }

    function saveIfHidden() {
      if (document.visibilityState === "hidden") saveNow();
    }

    function confirmLeaving(event: BeforeUnloadEvent) {
      const state = saved.current;

      const unsaved =
        latest.current.editing &&
        (!state.stopped || state.failed) &&
        (session
          .documentAssets()
          .some((asset) => asset.status !== "uploaded") ||
          saving() ||
          state.failed ||
          (latest.current.key !== state.key &&
            !(
              state.version === 0 &&
              latest.current.blank(latest.current.content)
            )));

      if (unsaved) event.preventDefault();
    }

    document.addEventListener("visibilitychange", saveIfHidden);
    window.addEventListener("pagehide", saveNow);
    window.addEventListener("beforeunload", confirmLeaving);

    return () => {
      document.removeEventListener("visibilitychange", saveIfHidden);
      window.removeEventListener("pagehide", saveNow);
      window.removeEventListener("beforeunload", confirmLeaving);
    };
  }, [save, saving, session]);

  // Unmounting mid-edit saves what the timer had not yet; keepalive lets the
  // request outlive a page that is closing.
  useEffect(
    () => () => {
      save(true, true);
    },
    [save]
  );

  return {
    beforeLeave() {
      const state = saved.current;

      if (state.stopped) return state.failed ? CONFLICT_MESSAGE : null;

      const limitError = save();

      if (limitError) return limitError;

      return saving() ? state.lastSave.then(() => !state.failed) : null;
    },
    async forSubmission() {
      const state = saved.current;
      await state.lastSave;

      if (uncertain.current) await persist(uncertain.current, false);

      if (state.stopped) {
        throw new Error("This draft changed. Reopen it before sending.");
      }

      const snapshot = latest.current.current();
      const limitError = composerBodyLimitError(snapshot);

      if (limitError) throw new Error(limitError);

      if (state.failed) {
        throw new Error("Could not confirm the last draft save. Try again.");
      }

      // A lost response may already have consumed the draft. An unchanged retry
      // must reuse that attempt before an autosave can create another version.
      state.submittedContent = JSON.stringify(snapshot);
      const { version } = state;

      return {
        identity: version ? { draftId, draftVersion: version } : {},
        recover: () =>
          putDraft(client, mailboxId, draftId, {
            ...snapshot,
            expectedVersion: version,
          }),
      };
    },
    /** An explicit close must keep the editor open until its last write succeeds. */
    async flush() {
      const state = saved.current;

      if (state.stopped) {
        toast.error(CONFLICT_MESSAGE);

        return false;
      }

      const limitError = save();

      if (limitError) {
        toast.error(limitError);

        return false;
      }

      await state.lastSave;

      return !state.failed && !state.stopped;
    },
    /** Stops saving and deletes the draft, if one was saved. */
    discard: async () => {
      const state = saved.current;
      state.discarding = true;

      await state.lastSave;

      if (uncertain.current) {
        try {
          await persist(uncertain.current, false);
        } catch (error) {
          state.discarding = false;
          throw error;
        }
      }

      // Discarding a conflicted local copy leaves the other editor's revision intact.
      if (state.stopped) {
        session.setRetainUploads(false);
        applyMailboxChange(client, mailboxId);

        return;
      }

      try {
        if (state.version) await deleteDraft(mailboxId, draftId, state.version);
      } catch (error) {
        state.discarding = false;

        if (error instanceof ApiError && error.status === 409) {
          state.stopped = true;
        }

        throw error;
      }

      state.stopped = true;
      session.setRetainUploads(false);
      forgetDrafts(client, mailboxId, [draftId]);
    },
    /** Stops saving once the draft is gone: sent (the server deleted it), or discarded from the list. */
    ended: () => {
      saved.current.stopped = true;
      forgetDrafts(client, latest.current.mailboxId, [draftId]);
    },
  };
}
