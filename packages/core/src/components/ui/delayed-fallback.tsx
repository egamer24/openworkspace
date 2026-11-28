import type { ReactNode } from "react";

import { useDelayedPending } from "../../hooks/use-delayed-pending";
import { cn } from "../../lib/utils";

/**
 * `fallback` (a skeleton or spinner) while `pending`, but only if it lasts
 * past the delay, and then for at least the minimum (see
 * `useDelayedPending`); `children` after. Before the delay the fallback is
 * laid out unseen, so its space is held and nothing jumps when it shows.
 * As a Suspense fallback, leave out `pending`.
 */
export function DelayedFallback({
  pending = true,
  fallback,
  children,
}: {
  pending?: boolean;
  fallback: ReactNode;
  children?: ReactNode;
}) {
  const shown = useDelayedPending(pending);

  if (!pending && !shown) return children;

  return <PlaceholderFrame shown={shown}>{fallback}</PlaceholderFrame>;
}

/**
 * A placeholder laid out in place: seen once `shown` (from
 * `useDelayedPending`), unseen and inert before, holding its space. For a
 * screen that returns early while loading; otherwise use `DelayedFallback`.
 */
export function PlaceholderFrame({
  shown,
  children,
}: {
  shown: boolean;
  children: ReactNode;
}) {
  return (
    <div
      data-slot="placeholder-frame"
      className={cn("contents", !shown && "invisible")}
      aria-hidden={shown ? undefined : true}
      inert={!shown}
    >
      {children}
    </div>
  );
}
