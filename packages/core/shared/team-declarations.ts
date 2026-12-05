import { z } from "zod";

/*
 * Teams declared in alchemy.run.ts: their name, handle and description. Who
 * is on them is the workspace's to manage, so a declaration names no one.
 */
export const declaredTeamSchema = z.object({
  name: z.string().trim().min(2).max(80),
  /** The handle SSO apps see and declared apps' `access` names, such as stripe-admins. */
  slug: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(
      /^[a-z0-9]+(?:-[a-z0-9]+)*$/u,
      "Use lowercase letters, digits and single hyphens"
    ),
  description: z.string().trim().max(240).nullable(),
});

export type DeclaredTeam = z.infer<typeof declaredTeamSchema>;

export const declaredTeamsSchema = z
  .array(declaredTeamSchema)
  .refine(
    (teams) => new Set(teams.map((team) => team.slug)).size === teams.length,
    "Two teams declare the same handle"
  );
