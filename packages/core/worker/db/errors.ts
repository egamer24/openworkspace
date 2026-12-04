/**
 * Whether a failed D1 statement (or a batch it was part of) broke a
 * constraint on this column, e.g. "access_link_claims.access_link_id";
 * `kind` narrows it to one kind, e.g. "NOT NULL". Drizzle wraps D1's
 * error, so the whole cause chain is searched.
 */
export function violatesConstraintOn(
  cause: unknown,
  column: string,
  kind?: "NOT NULL" | "UNIQUE"
) {
  const failure = `${kind ? `${kind} ` : ""}constraint failed: ${column}`;

  for (let current = cause; current instanceof Error; current = current.cause) {
    if (current.message.includes(failure)) return true;
  }

  return false;
}

/** Whether a failed D1 statement (or its batch) broke a foreign key: a row still references what it deletes. */
export function violatesForeignKey(cause: unknown) {
  for (let current = cause; current instanceof Error; current = current.cause) {
    if (current.message.includes("FOREIGN KEY constraint failed")) return true;
  }

  return false;
}

/** Whether a failed D1 statement (or its batch) broke any unique constraint. */
export function violatesUniqueConstraint(cause: unknown) {
  for (let current = cause; current instanceof Error; current = current.cause) {
    if (current.message.includes("UNIQUE constraint failed")) return true;
  }

  return false;
}

/**
 * The one way a write's conflict becomes a 409: runs `write`, and when it
 * breaks a unique constraint `taken` names (a column, or a unique index's
 * columns as SQLite lists them, e.g. "mailboxes.domain,
 * mailboxes.local_part"), answers that constraint's message; null once
 * written. Any other error is thrown, so a failure is never reported as a
 * conflict. Work after the write (announcements) belongs outside `write`.
 */
export async function uniqueConflict<Written>(
  write: () => Promise<Written>,
  taken: Readonly<Record<string, string>>
) {
  try {
    await write();
  } catch (error) {
    // In order: one entry's columns may begin with another's.
    for (const [column, message] of Object.entries(taken)) {
      if (violatesConstraintOn(error, column, "UNIQUE")) return message;
    }

    throw error;
  }

  return null;
}
