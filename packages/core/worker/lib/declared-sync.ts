/**
 * How what alchemy.run.ts declares (SSO apps, webhooks) applied:
 * - "applied": all of it;
 * - "partial": some couldn't (a team missing, a conflict); what could is
 *   written, and the rest applies once what it names exists;
 * - "waiting": none yet: there is no administrator to own it.
 */
export type DeclaredStatus = "applied" | "partial" | "waiting";

export type DeclaredOutcome = {
  status: DeclaredStatus;
  /** Why some didn't apply, one line each, e.g. the team an app names that doesn't exist. */
  problems: string[];
};

/**
 * Applies one kind of declarations to D1, one run at a time: the deploy
 * applies them (POST /api/deploy/declarations), and so do the events that
 * change what they name (the first administrator, a team). A run already
 * under way finishes first, so one that read the old teams can't overwrite
 * one that read the new ones.
 */
export function declaredApplier(options: {
  source: (env: Env) => string;
  apply: (
    env: Env,
    source: string,
    reapplying: boolean
  ) => Promise<DeclaredOutcome>;
}) {
  let queue: Promise<unknown> = Promise.resolve();

  function run(env: Env, reapplying: boolean) {
    const next = queue
      .catch(() => undefined)
      .then(() => options.apply(env, options.source(env), reapplying));

    queue = next;

    return next;
  }

  return {
    /** Applies them now: a deploy changed them, or the first administrator exists. */
    apply: (env: Env) => run(env, false),
    /** Applies them again: what they name (a team) changed. */
    reapply: (env: Env) => run(env, true),
  };
}
