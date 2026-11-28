import type { ReactNode } from "react";

import { cn } from "../../lib/utils";

/**
 * Content kept on screen while what replaces it loads (a list's previous
 * folder, search or page): it can't be used meanwhile, and if the wait
 * passes the placeholder delay it dims under a thin progress bar. Quick
 * loads change nothing visible.
 */
export function StaleContent({
  stale,
  className,
  children,
}: {
  stale: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      data-slot="stale-content"
      aria-busy={stale || undefined}
      className={cn("relative", className)}
    >
      <div
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute inset-x-0 top-0 z-30 h-0.5 overflow-hidden transition-opacity",
          stale ? "opacity-100 delay-150 duration-200" : "opacity-0 duration-0"
        )}
      >
        {stale ? (
          <div className="bg-primary animate-progress-slide h-full w-1/3" />
        ) : null}
      </div>
      <div
        inert={stale}
        className={cn(
          "transition-opacity",
          stale ? "opacity-55 delay-150 duration-300" : "duration-150"
        )}
      >
        {children}
      </div>
    </div>
  );
}
