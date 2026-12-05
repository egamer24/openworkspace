import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import { declaredTeamSchema } from "../shared/team-declarations.ts";

export type TeamProps = {
  name: string;
  /** The handle SSO apps see and an app's `access` names, such as stripe-admins. */
  slug: string;
  description?: string;
};

export type Team = Resource<
  "OpenWorkspace.Team",
  TeamProps,
  {
    slug: string;
    /** What the Worker stores. */
    declaration: Redacted.Redacted<string>;
  }
>;

/**
 * A team declared in code: its name, handle and description. People are
 * put on it in the workspace. A team with the handle that already exists is
 * taken over; one taken out of the code stays, as an ordinary team.
 */
export const Team = Resource<Team>("OpenWorkspace.Team");

const teamProvider = Provider.succeed(Team, {
  reconcile: ({ news }: { news: TeamProps }) =>
    Effect.sync(() => {
      const declaration = declaredTeamSchema.parse({
        name: news.name,
        slug: news.slug,
        description: news.description ?? null,
      });

      return {
        slug: declaration.slug,
        declaration: Redacted.make(JSON.stringify(declaration)),
      };
    }),
  delete: () => Effect.void,
  read: ({ output }: { output?: Team["Attributes"] }) => Effect.succeed(output),
  list: () => Effect.succeed([]),
});

/** The provider for `Team`. */
export const teamProviders = () => teamProvider;
