/** What a share target takes (`ShareTarget.accepts`). */
export type ShareAccepts = { files?: string[]; text?: boolean };

/** What was shared, as far as choosing a target goes. */
export type SharedKinds = { fileTypes: string[]; hasText: boolean };

function baseType(contentType: string) {
  return (contentType.split(";")[0] ?? "").trim().toLowerCase();
}

/** A content type against a pattern: exact, "image/*", or "*" / "*\/*". */
function typeMatches(contentType: string, pattern: string) {
  const wanted = baseType(pattern);

  if (wanted === "*" || wanted === "*/*") return true;
  const type = baseType(contentType);

  if (wanted.endsWith("/*")) return type.startsWith(wanted.slice(0, -1));

  return type === wanted;
}

/**
 * Whether a target takes what was shared: with files, each must match one
 * of its patterns (a file of no known type only "*"); without, it must
 * take text. Nothing shared goes nowhere.
 */
export function shareAccepted(accepts: ShareAccepts, shared: SharedKinds) {
  if (shared.fileTypes.length) {
    const patterns = accepts.files ?? [];

    return shared.fileTypes.every((type) =>
      patterns.some((pattern) => typeMatches(type, pattern))
    );
  }

  return shared.hasText && accepts.text === true;
}
