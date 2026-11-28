import type { AdminTeamMember } from "./types";

/**
 * What a save sends to make a team's members `before` into `after`: who was
 * added or had their send rights changed, and who was removed. Undefined
 * when nothing changed.
 */
export function memberChangeRequest(
  before: readonly AdminTeamMember[],
  after: readonly AdminTeamMember[]
) {
  const canSend = new Map(
    before.map((member) => [member.userId, member.canSend])
  );

  const kept = new Set(after.map((member) => member.userId));

  const added = after.filter(
    (member) => canSend.get(member.userId) !== member.canSend
  );

  const removed = [...canSend.keys()].filter((userId) => !kept.has(userId));

  return added.length || removed.length ? { added, removed } : undefined;
}
