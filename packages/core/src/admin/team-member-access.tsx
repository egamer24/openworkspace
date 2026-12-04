import { Switch } from "../components/ui/switch";
import { PeoplePicker } from "./people-picker";
import type { AdminTeamMember, AdminTeamPermission, AdminUser } from "./types";

/**
 * Who is on a team, and which team permissions each member holds (e.g.
 * sending from the team's addresses); someone added starts with all of them.
 */
export function TeamMemberAccess({
  users,
  permissions,
  value,
  onChange,
}: {
  users: AdminUser[];
  permissions: AdminTeamPermission[];
  value: AdminTeamMember[];
  onChange: (value: AdminTeamMember[]) => void;
}) {
  const held = new Map(
    value.map((member) => [member.userId, member.permissions])
  );

  const toggle = (userId: string, permission: string, checked: boolean) =>
    onChange(
      value.map((member) =>
        member.userId === userId
          ? {
              ...member,
              permissions: checked
                ? [...member.permissions, permission]
                : member.permissions.filter((id) => id !== permission),
            }
          : member
      )
    );

  return (
    <PeoplePicker
      label="Team members"
      users={users}
      value={value.map((member) => member.userId)}
      onChange={(ids) =>
        onChange(
          ids.map((userId) => ({
            userId,
            permissions:
              held.get(userId) ??
              permissions.map((permission) => permission.id),
          }))
        )
      }
      emptyText="No members yet. Search above to add people."
      renderMember={(userId) =>
        permissions.map((permission) => (
          <label
            key={permission.id}
            className="text-muted-foreground flex shrink-0 items-center gap-2.5"
            title={permission.description}
          >
            <span className="hidden sm:inline">{permission.label}</span>
            <Switch
              size="sm"
              aria-label={permission.label}
              checked={held.get(userId)?.includes(permission.id) ?? true}
              onCheckedChange={(checked) =>
                toggle(userId, permission.id, checked)
              }
            />
          </label>
        ))
      }
    />
  );
}
