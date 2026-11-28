const SEARCH_TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;
const MAX_SEARCH_TOKENS = 24;

/**
 * User input never reaches FTS5 query syntax directly. Each Unicode word is
 * quoted and treated as a prefix, which supports partial names and addresses.
 */
export function emailSearchTokens(value: string) {
  const tokens = value.normalize("NFKC").match(SEARCH_TOKEN_PATTERN) ?? [];

  return [...new Set(tokens)].slice(0, MAX_SEARCH_TOKENS);
}

export function buildEmailSearchQuery(value: string) {
  const unique = emailSearchTokens(value);

  return unique.length
    ? unique.map((token) => `"${token}"*`).join(" AND ")
    : null;
}

function foldSearchText(value: string) {
  return value.normalize("NFKD").replaceAll(/\p{M}/gu, "").toLowerCase();
}

/** Drafts have no FTS row. Match the same word prefixes across their searchable fields. */
export function draftSearchMatcher(value: string) {
  const prefixes = emailSearchTokens(foldSearchText(value));

  return (text: string) => {
    const words = foldSearchText(text).match(SEARCH_TOKEN_PATTERN) ?? [];

    return (
      prefixes.length > 0 &&
      prefixes.every((prefix) => words.some((word) => word.startsWith(prefix)))
    );
  };
}
