import { z } from "zod";

/**
 * Turning a directory (people, their aliases, groups and their members)
 * into OpenWorkspace members, mailboxes and teams. Pure: the plan is what
 * a dry run prints and what the command then carries out.
 */

const directoryUserSchema = z.object({
  email: z.string(),
  name: z.string(),
  aliases: z.array(z.string()),
  suspended: z.boolean(),
  isAdmin: z.boolean(),
});

export type DirectoryUser = z.infer<typeof directoryUserSchema>;

const directoryGroupSchema = z.object({
  // Groups without mail use their stable source key for membership and retries.
  key: z.string().optional(),
  sourceId: z.string().optional(),
  mailboxSkipReason: z.string().optional(),
  mailboxReadError: z.string().optional(),
  email: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  aliases: z.array(z.string()),
  /** Member addresses (people or other groups), or "*" for everyone in the organization. */
  members: z.array(z.string()),
  /** A Google collaborative inbox: a shared inbox rather than a mailing list. */
  sharedInbox: z.boolean(),
  /** Whether members may send as the group; null when settings were not requested. */
  membersCanSend: z.boolean().nullable(),
  /** Who may write to it, when known. */
  posting: z.enum(["anyone", "workspace", "members"]).nullable(),
});

export type DirectoryGroup = z.infer<typeof directoryGroupSchema>;

/** A directory, as read from Google or saved with --save-directory. */
export const directorySchema = z.object({
  users: z.array(directoryUserSchema),
  groups: z.array(directoryGroupSchema),
});

export type Directory = z.infer<typeof directorySchema>;

/** What the workspace has about people and teams (GET /api/admin/state, trimmed). */
export const adminStateSchema = z.object({
  /** `domains` from alchemy.run.ts, primary first: where new addresses may go. */
  domains: z.array(z.string()),
  users: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      /** What they sign in as: their primary address. */
      email: z.string(),
      status: z.string(),
    })
  ),
  teamPermissions: z.array(z.object({ id: z.string() })),
  teams: z.array(
    z.object({
      id: z.string(),
      slug: z.string(),
      name: z.string(),
      /** A team for everyone keeps no members. */
      everyone: z.boolean(),
      members: z.array(
        z.object({ userId: z.string(), permissions: z.array(z.string()) })
      ),
    })
  ),
});

/** The mail module's addresses (GET /api/admin/mailboxes, trimmed). */
export const adminMailboxesSchema = z.object({
  mailboxes: z.array(
    z.object({
      id: z.string(),
      address: z.string(),
      ownerUserId: z.string().nullable(),
      teamId: z.string().nullable(),
    })
  ),
});

/** Mail's team permission: a member may send from the team's addresses. */
export const SEND_MAIL = "send_mail";

/** What the workspace already has, as the plan reads it. */
export type WorkspaceState = Omit<
  z.infer<typeof adminStateSchema>,
  "teams" | "teamPermissions"
> &
  z.infer<typeof adminMailboxesSchema> & {
    /** Every team permission there is: what a member who may send holds. */
    teamPermissions: string[];
    teams: (Omit<
      z.infer<typeof adminStateSchema>["teams"][number],
      "members"
    > & { members: { userId: string; canSend: boolean }[] })[];
  };

/** The workspace's state, from its people and teams and its addresses. */
export function workspaceState(
  admin: z.infer<typeof adminStateSchema>,
  addresses: z.infer<typeof adminMailboxesSchema>
) {
  return {
    ...admin,
    ...addresses,
    teamPermissions: admin.teamPermissions.map((permission) => permission.id),
    teams: admin.teams.map((team) => ({
      ...team,
      members: team.members.map((member) => ({
        userId: member.userId,
        canSend: member.permissions.includes(SEND_MAIL),
      })),
    })),
  } satisfies WorkspaceState;
}

export type PlanOptions = {
  includeSuspended: boolean;
  /** Groups that are not collaborative inboxes become mailing lists (default) or shared inboxes. */
  groupDelivery: "list" | "inbox";
};

export type Action =
  | { kind: "invite"; name: string; email: string }
  | {
      kind: "alias";
      target: string;
      address: string;
      displayName: string;
      teamId: string | null;
    }
  | {
      kind: "team";
      teamId: string;
      slug: string;
      name: string;
      description: string | null;
      everyone: boolean;
      memberEmails: string[];
      canSend: boolean;
    }
  | {
      /**
       * People of a group missing from the team an earlier, interrupted run
       * made (one of its requests failed); active or invited, never disabled.
       */
      kind: "team-members";
      teamId: string;
      slug: string;
      memberEmails: string[];
      canSend: boolean;
    }
  | {
      kind: "team-mailbox";
      teamId: string;
      teamSlug: string;
      address: string;
      displayName: string;
      delivery: "list" | "inbox";
      listPosting: "anyone" | "workspace" | "members";
    };

export type Plan = {
  actions: Action[];
  /** Already in the workspace, left as they are. */
  existing: string[];
  skipped: { what: string; reason: string }[];
  sourceErrors: { what: string; reason: string }[];
  /** Directory administrators, to make administrators by hand (that needs admin.access). */
  administrators: string[];
};

const normalize = (address: string) => address.trim().toLowerCase();

/** Workspace statuses of people a team may take: not disabled. */
const joinableStatuses = new Set(["active", "invited"]);
const domainOf = (address: string) => normalize(address).split("@")[1] ?? "";
const localPart = (address: string) => normalize(address).split("@")[0] ?? "";

/** A team handle from text: lowercase letters, digits and single dashes, at most `max` long. */
function slugify(text: string, max = 64) {
  const slug = text
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "")
    .slice(0, max)
    .replace(/-+$/u, "");

  return slug.length >= 2 ? slug : `team-${slug || "x"}`;
}

/** Keep imported teams' saved handles and allocate new ones within this directory. */
function planTeams(
  groups: DirectoryGroup[],
  existingTeams: WorkspaceState["teams"]
) {
  const byId = new Map(existingTeams.map((team) => [team.id, team]));
  const emailBases = new Set<string>();
  const sharedEmailBases = new Set<string>();
  const used = new Set<string>();

  const entries = groups.map((group) => {
    const key = normalize(group.key ?? group.email);

    const hash = new Bun.CryptoHasher("sha256")
      .update(group.sourceId ?? key)
      .digest("hex");

    const teamId = `team_import_${hash}`;
    const existing = byId.get(teamId);

    if (existing) used.add(existing.slug);

    const email = normalize(group.email);
    const name = normalize(group.name);

    const base = email
      ? slugify(localPart(email))
      : slugify(/[a-z0-9]/u.test(name) ? name : key);

    if (email) {
      if (emailBases.has(base)) sharedEmailBases.add(base);
      emailBases.add(base);
    }

    return { group, teamId, existing, email, base, slug: existing?.slug ?? "" };
  });

  // Groups with mail get their address-based handles first. Names from other
  // providers can then use the same suffix rule without displacing a mail group.
  for (const entry of [
    ...entries.filter((e) => e.email),
    ...entries.filter((e) => !e.email),
  ]) {
    if (entry.existing) continue;
    const { email, base } = entry;

    const wanted =
      email && sharedEmailBases.has(base)
        ? slugify(`${localPart(email)}-${domainOf(email)}`)
        : base;

    let slug = wanted;

    for (let n = 2; used.has(slug); n += 1) {
      const suffix = `-${n}`;
      slug = slugify(wanted, 64 - suffix.length) + suffix;
    }

    used.add(slug);
    entry.slug = slug;
  }

  return entries;
}

/** Names must be 2–80 characters. */
function displayName(name: string, fallback: string) {
  const trimmed = name.trim().slice(0, 80);

  return trimmed.length >= 2
    ? trimmed
    : localPart(fallback).slice(0, 80).padEnd(2, "-");
}

/** A group's members with nested groups flattened: everyone in the organization, or these people. */
type GroupMembers = { everyone: boolean; people: Set<string> };

function mailboxSkipReason(
  group: DirectoryGroup,
  delivery: PlanOptions["groupDelivery"],
  existing: WorkspaceState["teams"][number] | undefined,
  everyone: boolean
) {
  if (group.mailboxSkipReason || delivery !== "inbox") {
    return group.mailboxSkipReason;
  }

  if (group.posting && group.posting !== "anyone") {
    return "a shared inbox cannot enforce this posting restriction";
  }

  if (group.membersCanSend === false) {
    // Everyone teams always grant send access. A resumed import also keeps
    // the rights of members already on the team.
    if (existing?.everyone ?? everyone) {
      return "an Everyone team cannot have a read-only shared inbox";
    }

    if (existing?.members.some((member) => member.canSend)) {
      return "existing team members have send access; review their rights before importing this read-only inbox";
    }
  }

  return undefined;
}

export function planDirectory(
  directory: Directory,
  state: WorkspaceState,
  options: PlanOptions
) {
  const domains = new Set(state.domains.map((domain) => normalize(domain)));

  const owners = new Map(
    state.users.map((user) => [user.id, normalize(user.email)])
  );

  const teamNames = new Map(state.teams.map((team) => [team.id, team.name]));

  const addressOwners = new Map(
    state.mailboxes.map((mailbox) => [
      normalize(mailbox.address),
      mailbox.ownerUserId
        ? (owners.get(mailbox.ownerUserId) ?? mailbox.ownerUserId)
        : (mailbox.teamId ?? mailbox.id),
    ])
  );

  function ownerLabel(owner: string) {
    const team = teamNames.get(owner);

    return team ? `team ${team}` : owner;
  }

  const knownPeople = new Set(state.users.map((user) => normalize(user.email)));

  /** People here a team may take: not a disabled account. */
  const joinable = new Set(
    state.users.flatMap((user) =>
      joinableStatuses.has(user.status) ? [normalize(user.email)] : []
    )
  );

  const existingSlugs = new Set(state.teams.map((team) => team.slug));

  const userIdOf = new Map(
    state.users.map((user) => [normalize(user.email), user.id])
  );

  const aliases: Extract<Action, { kind: "alias" }>[] = [];

  const plan: Plan = {
    actions: [],
    existing: [],
    skipped: [],
    sourceErrors: [],
    administrators: [],
  };

  const inWorkspace = (address: string) => domains.has(domainOf(address));

  const claim = (address: string, owner: string) => {
    const key = normalize(address);

    if (addressOwners.has(key)) return false;
    addressOwners.set(key, owner);

    return true;
  };

  // People first: teams name them as members.
  const people = new Set<string>(joinable);

  for (const user of directory.users) {
    const email = normalize(user.email);

    if (user.suspended && !options.includeSuspended) {
      people.delete(email);
      plan.skipped.push({ what: email, reason: "suspended" });
      continue;
    }

    if (!inWorkspace(email)) {
      plan.skipped.push({
        what: email,
        reason: `${domainOf(email)} is not one of the workspace's domains`,
      });
      continue;
    }

    if (knownPeople.has(email) && !joinable.has(email)) {
      plan.skipped.push({
        what: email,
        reason: "disabled here: left off teams",
      });
      continue;
    }

    if (knownPeople.has(email)) {
      plan.existing.push(email);
    } else if (claim(email, email)) {
      plan.actions.push({
        kind: "invite",
        name: displayName(user.name, email),
        email,
      });
    } else {
      plan.skipped.push({
        what: email,
        reason: "the address is already a mailbox",
      });
      continue;
    }

    people.add(email);

    if (user.isAdmin) plan.administrators.push(email);

    for (const alias of user.aliases.map(normalize)) {
      const owner = addressOwners.get(alias);

      if (!inWorkspace(alias)) {
        plan.skipped.push({
          what: alias,
          reason: `alias of ${email} in another domain`,
        });
      } else if (owner === undefined) {
        claim(alias, email);
        aliases.push({
          kind: "alias",
          target: email,
          teamId: null,
          address: alias,
          displayName: displayName(user.name, email),
        });
      } else if (owner === email) {
        plan.existing.push(alias);
      } else {
        plan.skipped.push({
          what: alias,
          reason: `alias of ${email} already belongs to ${ownerLabel(owner)}`,
        });
      }
    }
  }

  // Group members, nested groups flattened.
  const groupsByEmail = new Map(
    directory.groups.map((group) => [
      normalize(group.key ?? group.email),
      group,
    ])
  );

  const membersOf = (group: DirectoryGroup, seen = new Set<string>()) => {
    const result: GroupMembers = { everyone: false, people: new Set<string>() };
    seen.add(normalize(group.key ?? group.email));

    for (const member of group.members.map(normalize)) {
      if (member === "*") result.everyone = true;
      const nested = groupsByEmail.get(member);

      if (nested && !seen.has(member)) {
        const inner = membersOf(nested, seen);
        result.everyone ||= inner.everyone;

        for (const person of inner.people) result.people.add(person);
      } else if (people.has(member)) {
        result.people.add(member);
      }
    }

    return result;
  };

  for (const { group, teamId, email, existing, slug } of planTeams(
    directory.groups,
    state.teams
  )) {
    const addresses = [email, ...group.aliases.map(normalize)].filter(Boolean);
    const { everyone, people: members } = membersOf(group);

    if (!existing && existingSlugs.has(slug)) {
      plan.skipped.push({
        what: group.email || group.name,
        reason: `team handle ${slug} already belongs to another team`,
      });
      continue;
    }

    const taken = addresses.find(
      (address) =>
        addressOwners.has(address) && addressOwners.get(address) !== teamId
    );

    if (taken) {
      plan.skipped.push({
        what: group.email || group.name,
        reason: `${taken} for team ${group.name} already belongs to ${ownerLabel(addressOwners.get(taken) ?? taken)}`,
      });
      continue;
    }

    teamNames.set(teamId, group.name);

    const outside = group.members
      .map(normalize)
      .filter(
        (member) =>
          member !== "*" && !groupsByEmail.has(member) && !people.has(member)
      );

    if (outside.length) {
      plan.skipped.push({
        what: `${email || group.name} members`,
        reason: `not people here: ${outside.join(", ")}`,
      });
    }

    // If Google could not return the policy, defer explicit memberships until
    // the next run can assign their actual send permission.
    const memberEmails = group.mailboxReadError ? [] : [...members];
    const canSend = group.membersCanSend ?? true;

    if (existing) {
      plan.existing.push(`team ${slug}`);
      const on = new Set(existing.members.map((member) => member.userId));

      // People invited by this plan, or not added to the team before.
      const missing = existing.everyone
        ? []
        : memberEmails.filter((person) => {
            const userId = userIdOf.get(person);

            return !userId || !on.has(userId);
          });

      if (missing.length) {
        plan.actions.push({
          kind: "team-members",
          teamId,
          slug,
          memberEmails: missing,
          canSend,
        });
      }
    } else {
      plan.actions.push({
        kind: "team",
        teamId,
        slug,
        name: displayName(group.name, email),
        description: group.description?.slice(0, 240) || null,
        everyone,
        memberEmails: everyone ? [] : memberEmails,
        canSend: everyone || canSend,
      });
    }

    if (group.mailboxReadError) {
      plan.sourceErrors.push({
        what: addresses.join(", "),
        reason: group.mailboxReadError,
      });
      continue;
    }

    const delivery = group.sharedInbox ? "inbox" : options.groupDelivery;

    const reason = mailboxSkipReason(group, delivery, existing, everyone);

    if (reason) {
      plan.skipped.push({ what: addresses.join(", "), reason });
      continue;
    }

    const target = addresses.find(inWorkspace);

    for (const address of addresses) {
      if (!inWorkspace(address)) {
        plan.skipped.push({
          what: address,
          reason: `${domainOf(address)} is not one of the workspace's domains`,
        });
      } else if (addressOwners.has(address)) {
        plan.existing.push(address);
      } else if (target && address !== target) {
        claim(address, teamId);
        aliases.push({
          kind: "alias",
          target,
          teamId,
          address,
          displayName: displayName(group.name, email),
        });
      } else {
        claim(address, teamId);
        plan.actions.push({
          kind: "team-mailbox",
          teamId,
          teamSlug: slug,
          address,
          displayName: displayName(group.name, email),
          delivery,
          listPosting: group.posting ?? "workspace",
        });
      }
    }
  }

  // All alias targets must exist before the executor resolves their mailbox IDs.
  plan.actions.push(...aliases);

  return plan;
}

/** The plan as lines for a terminal. */
export function describePlan(plan: Plan) {
  const lines: string[] = [];

  for (const action of plan.actions) {
    switch (action.kind) {
      case "invite": {
        lines.push(
          `invite   ${action.name} <${action.email}> (with a personal mailbox)`
        );
        break;
      }

      case "alias": {
        lines.push(`alias    ${action.address} → ${action.target}`);
        break;
      }

      case "team": {
        lines.push(
          `team     ${action.name} (${action.slug}): ${action.everyone ? "everyone" : `${action.memberEmails.length} members`} (team inboxes: ${action.canSend ? "read and send" : "read only"})`
        );
        break;
      }

      case "team-members": {
        lines.push(
          `members  team ${action.slug} (team inboxes: ${action.canSend ? "read and send" : "read only"}): add ${action.memberEmails.join(", ")}`
        );
        break;
      }

      case "team-mailbox": {
        lines.push(
          `mailbox  ${action.address} for team ${action.teamSlug}, ${action.delivery === "list" ? `mailing list (${action.listPosting} may post)` : "shared inbox"}`
        );
        break;
      }

      default: {
        const unexpected: never = action;
        throw new Error(`Unknown plan action ${JSON.stringify(unexpected)}`);
      }
    }
  }

  for (const what of plan.existing) lines.push(`exists   ${what}`);

  for (const { what, reason } of plan.skipped) {
    lines.push(`skip     ${what}: ${reason}`);
  }

  if (plan.administrators.length) {
    lines.push(
      `note     administrators in the directory, to promote by hand: ${plan.administrators.join(", ")}`
    );
  }

  return lines;
}
