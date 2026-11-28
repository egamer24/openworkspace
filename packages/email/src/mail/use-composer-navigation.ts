import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";
import { useBlocker } from "react-router";
import { toast } from "sonner";

import { parseMailPath } from "../../shared/mail-path";
import { composeDraftId } from "./mail-search-params";

type Editor = "new" | "reply";

type LeaveCheck = () => string | Promise<boolean> | null;

type RegisterCheck = (editor: Editor, check: LeaveCheck | null) => void;

export const ComposerLeaveChecks = createContext<RegisterCheck | null>(null);

export function useComposerLeaveCheck(editor: Editor, check: LeaveCheck) {
  const register = useContext(ComposerLeaveChecks);

  useLayoutEffect(() => {
    register?.(editor, check);

    return () => register?.(editor, null);
  }, [editor, check, register]);
}

export function warnBeforeClosing(error: string | null) {
  if (!error) return false;
  toast.error(error);

  return true;
}

// Recheck after a write: the user can keep typing or attach a file while it runs.
const readyToLeave: (checks: LeaveCheck[]) => boolean | Promise<boolean> = (
  checks
) => {
  const results = checks.map((check) => check());

  for (const result of results) {
    if (!(result instanceof Promise) && warnBeforeClosing(result)) return false;
  }

  if (results.some((result) => result instanceof Promise)) {
    return Promise.all(results).then(
      (saved) =>
        saved.every((result) => result !== false) && readyToLeave(checks)
    );
  }

  return true;
};

/** A reply and a compose window can be open together. React Router takes one blocker. */
export function useComposerNavigation(
  mailboxId: string | undefined,
  draftId: string | undefined
) {
  const checks = useRef<Record<Editor, LeaveCheck | null>>({
    new: null,
    reply: null,
  });

  const register: RegisterCheck = (editor, check) => {
    checks.current[editor] = check;
  };

  const pending = useRef<Promise<boolean> | null>(null);

  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    const target = parseMailPath(nextLocation.pathname);
    const nextDraft = new URLSearchParams(nextLocation.search).get("compose");

    const keepsWindow =
      target?.mailboxId === mailboxId && composeDraftId(nextDraft) === draftId;

    const leaving: LeaveCheck[] = [];

    if (currentLocation.pathname !== nextLocation.pathname) {
      leaving.push(() => checks.current.reply?.() ?? null);
    }

    if (!keepsWindow) {
      leaving.push(() => checks.current.new?.() ?? null);
    }

    const ready = readyToLeave(leaving);
    pending.current = ready === true ? null : Promise.resolve(ready);

    return pending.current !== null;
  });

  useEffect(() => {
    if (blocker.state !== "blocked") return;
    const attempt = pending.current;
    let active = true;
    void attempt?.then((ready) => {
      if (!active || pending.current !== attempt) return;
      pending.current = null;

      if (ready) blocker.proceed();
      else blocker.reset();
    });

    return () => {
      active = false;
    };
  }, [blocker]);

  return {
    register,
    canReplaceWindow: () =>
      readyToLeave([() => checks.current.new?.() ?? null]),
  };
}
