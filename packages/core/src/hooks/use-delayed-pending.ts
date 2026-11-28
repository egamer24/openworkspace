import { useEffect, useState } from "react";

/** How long a load may take before its placeholder shows. */
export const PLACEHOLDER_DELAY_MS = 150;

/** How long a placeholder that showed stays, so it never blinks. */
export const PLACEHOLDER_MIN_MS = 300;

/**
 * Whether a placeholder (skeleton, spinner) for `pending` should show: only
 * once it has been pending for `delay`, and then for at least `min`, even if
 * it settles sooner. Quick loads show no placeholder at all.
 */
export function useDelayedPending(
  pending: boolean,
  {
    delay = PLACEHOLDER_DELAY_MS,
    min = PLACEHOLDER_MIN_MS,
  }: { delay?: number; min?: number } = {}
) {
  const [shownAt, setShownAt] = useState<number | null>(null);

  useEffect(() => {
    if (pending === (shownAt !== null)) return;

    const timer = pending
      ? setTimeout(() => setShownAt(performance.now()), delay)
      : setTimeout(
          () => setShownAt(null),
          Math.max(0, (shownAt ?? 0) + min - performance.now())
        );

    return () => clearTimeout(timer);
  }, [pending, shownAt, delay, min]);

  return shownAt !== null;
}
