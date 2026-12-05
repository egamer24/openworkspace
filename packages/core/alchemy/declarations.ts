import { Action } from "alchemy";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { z } from "zod";

export type WorkspaceDeclarationsInput = {
  /** The live Worker's origin: its domain, or the local runtime's URL. */
  url: string | undefined;
  key: Redacted.Redacted<string>;
  /** What the Worker applies; here so a change of them runs this again. */
  teams: Redacted.Redacted<string>;
  apps: Redacted.Redacted<string>;
  webhooks: Redacted.Redacted<string>;
};

const outcome = z.object({
  status: z.enum(["applied", "partial", "waiting"]),
  problems: z.array(z.string()),
});

const answer = z.object({
  teams: outcome,
  apps: outcome,
  webhooks: outcome,
});

/** A Worker just deployed (or its domain just attached) may not answer at once. */
const ATTEMPTS = 12;
const RETRY_MS = 5000;

async function applyDeclarations(input: WorkspaceDeclarationsInput) {
  if (!input.url) {
    throw new Error("The Worker has no URL to apply the declarations at");
  }

  const url = new URL("/api/deploy/declarations", input.url);
  let failure = "";

  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one try after the other
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${Redacted.value(input.key)}` },
      });

      // A Worker that answers but refuses won't change its mind.
      if (response.ok || (response.status >= 400 && response.status < 500)) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the answer to this try
        const text = await response.text();

        if (!response.ok) {
          throw new Error(
            `The Worker refused to apply the declarations (${response.status}): ${text}`
          );
        }

        return answer.parse(JSON.parse(text));
      }

      failure = `HTTP ${response.status}`;
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith("The Worker refused")
      ) {
        throw error;
      }

      failure = error instanceof Error ? error.message : String(error);
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- waiting before the next try
    await new Promise<void>((resolve) => {
      setTimeout(resolve, RETRY_MS);
    });
  }

  throw new Error(
    `Could not reach the Worker at ${url.origin} to apply the declarations: ${failure}`
  );
}

/**
 * Applies the teams, SSO apps and webhooks alchemy.run.ts declares, once the
 * Worker that holds them is live, as migrations run once the database
 * exists. The Worker does the work (it signs back-channel logouts and
 * queues SCIM syncs); this asks it to, with the deploy's key, and fails the
 * deploy on what didn't apply, such as a team an app names that doesn't
 * exist. Without an administrator yet nothing applies: the first one's
 * sign-up applies them.
 */
export const WorkspaceDeclarations = Action(
  "OpenWorkspace.Declarations",
  (input: WorkspaceDeclarationsInput) =>
    Effect.gen(function* () {
      const result = yield* Effect.tryPromise({
        try: () => applyDeclarations(input),
        catch: (error) =>
          error instanceof Error ? error : new Error(String(error)),
      });

      const problems = [
        ...result.teams.problems.map((problem) => `Team ${problem}`),
        ...result.apps.problems.map((problem) => `SSO app ${problem}`),
        ...result.webhooks.problems.map((problem) => `Webhook ${problem}`),
      ];

      if (problems.length) {
        return yield* Effect.fail(
          new Error(
            `Some declarations in alchemy.run.ts didn't apply:\n${problems
              .map((problem) => `  ${problem}`)
              .join("\n")}`
          )
        );
      }

      if (
        result.apps.status === "waiting" ||
        result.webhooks.status === "waiting"
      ) {
        yield* Effect.logInfo(
          "Teams, SSO apps and webhooks apply once the first administrator signs up"
        );
      }

      return result.apps.status;
    })
);
