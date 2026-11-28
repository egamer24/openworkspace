import {
  createSerializer,
  parseAsBoolean,
  parseAsString,
  parseAsStringLiteral,
} from "nuqs";

/**
 * The mail screen's search params. `q`, `compose`, `match` and `quote` stay
 * across its pages. Opening a sheet adds a history entry, so Back closes it.
 */
export const mailSearchParams = {
  q: parseAsString.withDefault(""),
  /**
   * The open composer: `new-<draft id>` for a window opened here, whose
   * draft may not be saved yet, else a saved draft's id. React Router
   * sets it (see useMailController).
   */
  compose: parseAsString,
  /** The search hit a conversation opened from search shows first. */
  match: parseAsString,
  /** The hit is in quoted text. */
  quote: parseAsBoolean.withDefault(false),
  sheet: parseAsStringLiteral(["mailboxes"]).withOptions({ history: "push" }),
  /** The message whose original is shown. */
  original: parseAsString.withOptions({ history: "push" }),
};

/** A mail href with these search params set (null drops one); others drop. */
export const mailHref = createSerializer(mailSearchParams);

/** An unsaved window may have no row yet when history reopens it. */
export function composeDraftId(value: string | null) {
  return value?.startsWith("new-drf_") ? value.slice(4) : value;
}
