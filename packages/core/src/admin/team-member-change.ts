import { sameTeamPermissions } from "../../shared/workspace";
import type { AdminTeamMember } from "./types";

/**
 * What a save sends to make a team's members `before` into `after`: who was
 * added or had their team permissions changed, and who was removed.
 * Undefined when nothing changed.
 */
export function memberChangeRequest(
  before: readonly AdminTeamMember[],
  after: readonly AdminTeamMember[]
) {
  const held = new Map(
    before.map((member) => [member.userId, member.permissions])
  );

  const kept = new Set(after.map((member) => member.userId));

  const added = after.filter((member) => {
    const previous = held.get(member.userId);

    return !previous || !sameTeamPermissions(previous, member.permissions);
  });

  const removed = [...held.keys()].filter((userId) => !kept.has(userId));

  return added.length || removed.length ? { added, removed } : undefined;
}
