/** Elements a target may be looked up as: one, or the first of several that exists. */
export type FocusTarget = () =>
  | HTMLElement
  | null
  | undefined
  | readonly (HTMLElement | null | undefined)[];

function shown(element: HTMLElement) {
  return (
    element.isConnected &&
    !element.closest("[inert]") &&
    element.checkVisibility({ visibilityProperty: true })
  );
}

function lookUp(target: FocusTarget) {
  const found = target();
  const candidates = Array.isArray(found) ? found : [found];

  return candidates.find(
    (element): element is HTMLElement => element != null && shown(element)
  );
}

/** The request waiting for its action's change of the page, if any. */
let pending: (() => void) | undefined;

/**
 * The one way focus follows an action that takes the focused element away
 * (a reader closing, a toolbar unmounting, a folder emptied, rows leaving
 * the list): when the page next changes so that focus has fallen to
 * `<body>` (or onto an element removed or hidden), `target` takes it,
 * looked up in that change, before it paints. Focus that stays on a control
 * is left there; nothing scrolls to show the target. Call it as the action
 * starts. The request ends once it has placed focus, when the person
 * presses a key or points somewhere, or when another request replaces it.
 *
 * Dialogs, sheets, menus and popovers give focus back through their own
 * `finalFocus`; this is for what has no popup to close.
 */
export function restoreFocus(target: FocusTarget) {
  if (typeof document === "undefined") return;
  pending?.();

  const place = () => {
    const active = document.activeElement;

    // Focus may pass through other controls first (a closing dialog gives
    // it back to its trigger, which then goes too): only its loss counts.
    const lost =
      !active ||
      active === document.body ||
      (active instanceof HTMLElement && !shown(active));

    if (!lost) return;
    const element = lookUp(target);

    if (!element) return;
    end();
    element.focus({ preventScroll: true });
  };

  // Each change React commits, before the browser paints it.
  const observer = new MutationObserver(place);

  const end = () => {
    observer.disconnect();
    removeEventListener("keydown", end, true);
    removeEventListener("pointerdown", end, true);

    if (pending === end) pending = undefined;
  };

  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
  });
  // What the person does next decides focus instead.
  addEventListener("keydown", end, true);
  addEventListener("pointerdown", end, true);
  pending = end;
}
