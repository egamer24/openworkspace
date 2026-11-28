import { ApiError } from "@open-workspace/core/ui";
import { useEffect, useRef } from "react";

const READ_VISIBILITY_DELAY_MS = 400;
const READ_RETRY_DELAY_MS = 2000;
const MAX_READ_ATTEMPTS = 2;
const MIN_VISIBLE_HEIGHT_PX = 120;

/**
 * Marks an unread message read only after a meaningful part of it remains
 * on screen, once: a message this mount saw read (as it arrived, or once
 * reported) and then marked unread was marked so on purpose, and stays.
 * The report shows as read at once (`read` turns true while it is in
 * flight); a failed one shows unread again and is retried here.
 */
export function useVisibleMessageRead({
  enabled,
  read,
  messageId,
  onVisible,
}: {
  /** Whether reading this message is reported at all. */
  enabled: boolean;
  read: boolean;
  messageId: string;
  onVisible: () => Promise<void>;
}) {
  const element = useRef<HTMLElement>(null);
  const onVisibleRef = useRef(onVisible);
  const readMessageId = useRef<string | null>(null);

  // The report of this message, across the effect's runs: its own optimistic
  // change of `read` runs the effect again while the report is in flight.
  const report = useRef({
    messageId,
    inFlight: false,
    attempts: 0,
    retryAt: 0,
    gaveUp: false,
  });

  useEffect(() => {
    onVisibleRef.current = onVisible;
  }, [onVisible]);

  useEffect(() => {
    if (report.current.messageId !== messageId) {
      report.current = {
        messageId,
        inFlight: false,
        attempts: 0,
        retryAt: 0,
        gaveUp: false,
      };
    }

    const state = report.current;

    // Read as it arrived, not by this mount's report in flight.
    if (read && !state.inFlight) readMessageId.current = messageId;

    if (
      !enabled ||
      read ||
      state.gaveUp ||
      readMessageId.current === messageId
    ) {
      return;
    }

    const target = element.current;

    if (!target) return;

    let intersecting = false;
    let stopped = false;
    let visibleTimer: ReturnType<typeof setTimeout> | undefined;

    const isVisible = () =>
      intersecting && document.visibilityState === "visible";

    const scheduleRead = (delay: number) => {
      clearTimeout(visibleTimer);

      if (!isVisible() || stopped) return;
      visibleTimer = setTimeout(
        async () => {
          visibleTimer = undefined;

          if (!isVisible() || stopped || state.gaveUp) return;

          // An earlier run's report still settling, or failed just now:
          // look again after it.
          if (state.inFlight || Date.now() < state.retryAt) {
            scheduleRead(READ_VISIBILITY_DELAY_MS);

            return;
          }

          state.inFlight = true;
          state.attempts += 1;

          try {
            await onVisibleRef.current();
            state.inFlight = false;
            readMessageId.current = messageId;

            if (!stopped) observer.disconnect();
          } catch (error) {
            state.inFlight = false;

            const retryable =
              !(error instanceof ApiError) || error.status >= 500;

            if (!retryable || state.attempts >= MAX_READ_ATTEMPTS) {
              state.gaveUp = true;
            } else {
              state.retryAt = Date.now() + READ_RETRY_DELAY_MS;

              if (!stopped) scheduleRead(READ_RETRY_DELAY_MS);
            }
          }
        },
        Math.max(delay, state.retryAt - Date.now())
      );
    };

    const handleIntersection = ([entry]: IntersectionObserverEntry[]) => {
      if (!entry) return;

      const requiredHeight = Math.min(
        MIN_VISIBLE_HEIGHT_PX,
        entry.boundingClientRect.height * 0.5
      );

      intersecting =
        entry.isIntersecting && entry.intersectionRect.height >= requiredHeight;

      if (!isVisible()) {
        clearTimeout(visibleTimer);
        visibleTimer = undefined;

        return;
      }

      if (!visibleTimer) scheduleRead(READ_VISIBILITY_DELAY_MS);
    };

    // The ratio that shows 120px (or half) of the message depends on its
    // height, which grows from the skeleton as the body loads: a long message
    // would never reach a ratio worked out for the skeleton.
    let visibilityThreshold = 0;
    let intersectionObserver: IntersectionObserver | undefined;

    const observeAtHeight = () => {
      const targetHeight = Math.max(target.getBoundingClientRect().height, 1);
      const threshold = Math.min(0.5, MIN_VISIBLE_HEIGHT_PX / targetHeight);

      if (threshold === visibilityThreshold) return;
      visibilityThreshold = threshold;
      intersectionObserver?.disconnect();
      intersectionObserver = new IntersectionObserver(handleIntersection, {
        rootMargin: "-8% 0px -8% 0px",
        threshold: [0, threshold],
      });
      intersectionObserver.observe(target);
    };

    const resizeObserver = new ResizeObserver(observeAtHeight);

    const observer = {
      disconnect() {
        resizeObserver.disconnect();
        intersectionObserver?.disconnect();
      },
    };

    observeAtHeight();
    resizeObserver.observe(target);

    const handleDocumentVisibility = () => {
      clearTimeout(visibleTimer);
      visibleTimer = undefined;

      if (isVisible()) scheduleRead(READ_VISIBILITY_DELAY_MS);
    };

    document.addEventListener("visibilitychange", handleDocumentVisibility);

    return () => {
      stopped = true;
      clearTimeout(visibleTimer);
      document.removeEventListener(
        "visibilitychange",
        handleDocumentVisibility
      );
      observer.disconnect();
    };
  }, [enabled, messageId, read]);

  return element;
}
