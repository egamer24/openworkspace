// Bundled modules run once. Each swapped page owns its listeners and observers.
export function onPage(setup: (signal: AbortSignal) => void) {
  document.addEventListener("astro:page-load", () => {
    const controller = new AbortController();
    document.addEventListener("astro:before-swap", () => controller.abort(), {
      once: true,
    });
    setup(controller.signal);
  });
}
