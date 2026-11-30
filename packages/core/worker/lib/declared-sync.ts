import { eq } from "drizzle-orm";

import { createDb } from "../db/client";
import { settings } from "../db/schema";
import { hashToken } from "./crypto";

/** Declarations that didn't apply in full wait this long in an isolate before they are tried again. */
const RETRY_MS = 60_000;

/**
 * How what alchemy.run.ts declares (SSO apps, webhooks) applies:
 * - "applied": all of it; nothing runs again until the declarations change;
 * - "partial": some couldn't (a team still missing, a conflict): tried
 *   again a minute later in an isolate, not on every request, since each
 *   try rewrites what it can;
 * - "waiting": not yet (no administrator to own it): tried on the next call.
 */
export type DeclaredOutcome = "applied" | "partial" | "waiting";

/**
 * Keeps one kind of declarations in D1: applied once per change of them
 * (their fingerprint is kept in settings under `key`, and per isolate),
 * concurrent callers sharing one run. A failure counts as partial.
 */
export function declaredSync(options: {
  key: string;
  label: string;
  source: (env: Env) => string;
  apply: (
    env: Env,
    source: string,
    reapplying: boolean
  ) => Promise<DeclaredOutcome>;
}) {
  let applied: string | undefined;
  let running: Promise<void> | undefined;
  let retry: { source: string; at: number } | undefined;

  async function run(env: Env, source: string, force = false) {
    const db = createDb(env.DB);
    const fingerprint = await hashToken(source);

    const [stored] = force
      ? []
      : await db
          .select({ value: settings.value })
          .from(settings)
          .where(eq(settings.key, options.key));

    if (stored?.value === fingerprint) {
      applied = source;

      return;
    }

    let outcome: DeclaredOutcome;

    try {
      outcome = await options.apply(env, source, force);
    } catch (error) {
      console.error(`Could not apply declared ${options.label}`, error);
      outcome = "partial";
    }

    if (outcome === "partial") {
      retry = { source, at: Date.now() + RETRY_MS };
      // What D1 holds no longer is what a stored fingerprint names: going
      // back to those declarations must apply them again.
      await db.delete(settings).where(eq(settings.key, options.key));
    }

    if (outcome !== "applied") return;
    const now = new Date();
    await db
      .insert(settings)
      .values({ key: options.key, value: fingerprint, updatedAt: now })
      .onConflictDoUpdate({
        target: settings.key,
        set: { value: fingerprint, updatedAt: now },
      });
    applied = source;
  }

  return {
    async sync(env: Env) {
      const source = options.source(env);

      if (applied === source) return;

      if (retry?.source === source && Date.now() < retry.at) return;

      running ??= run(env, source)
        .catch((error) =>
          console.error(`Could not apply declared ${options.label}`, error)
        )
        .finally(() => {
          running = undefined;
        });
      await running;
    },
    /**
     * Applies them again now, even if they had applied: what they name (a
     * team) changed. D1 is then right for every isolate, which keeps
     * skipping them. A run already under way finishes first, so one that
     * read the old teams can't come after this one; a run started after it
     * read the new ones, so a reapply at the same time joins it.
     */
    async reapply(env: Env) {
      await running;
      applied = undefined;
      retry = undefined;
      running ??= run(env, options.source(env), true)
        .catch((error) =>
          console.error(`Could not apply declared ${options.label}`, error)
        )
        .finally(() => {
          running = undefined;
        });
      await running;
    },
  };
}
