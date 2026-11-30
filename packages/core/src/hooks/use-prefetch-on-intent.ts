import { useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

/** Starts loading a destination's code and data; failures are left to the destination. */
export type IntentPrefetch = (queryClient: QueryClient) => void | Promise<void>;

/**
 * Props that start loading where a link or button leads as soon as the
 * person shows they mean to go there: pointer over it, keyboard focus, or a
 * touch starting. Spread `intent(prefetch)` on the element; `prefetch`
 * usually preloads the screen's code (`preloadable`) and prefetches its main
 * query, both of which skip what is already loaded or fresh.
 */
export function usePrefetchOnIntent() {
  const queryClient = useQueryClient();

  return (prefetch: IntentPrefetch | undefined) => {
    const start = () => {
      if (!prefetch) return;

      try {
        void Promise.resolve(prefetch(queryClient)).catch((error) =>
          console.warn("Prefetch failed", error)
        );
      } catch {
        // The destination loads (and reports) it again when opened.
      }
    };

    return { onPointerEnter: start, onFocus: start, onTouchStart: start };
  };
}
