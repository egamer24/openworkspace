import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { z } from "zod";

import { parseCliArgs } from "../args.ts";
import { commonOptions, connect, UsageError } from "../cli.ts";
import type { CliDeps } from "../cli.ts";
import { openInBrowser } from "../oauth.ts";
import { DIRECTORY_SCOPES } from "../protocol.ts";
import {
  failureKind,
  isSignInFailure,
  sendWithRetry,
  WorkspaceError,
} from "../workspace.ts";
import type { Workspace } from "../workspace.ts";
import { googleAccessToken, readGoogleDirectory } from "./google.ts";
import { invitationFile } from "./invitation-file.ts";
import {
  describePlan,
  directorySchema,
  planDirectory,
  adminMailboxesSchema,
  adminStateSchema,
  SEND_MAIL,
  workspaceState,
} from "./plan.ts";
import type { Action, Directory, Plan, WorkspaceState } from "./plan.ts";

const HELP = `bunx @open-workspace/create import people --google-credentials <file.json> [--admin admin@acme.com] --workspace https://mail.acme.com

Reads users, aliases and groups from Google Workspace (Admin SDK Directory API)
and creates members with personal mailboxes (aliases deliver to the primary mailbox), and
teams with their group addresses as mailing lists or shared inboxes. Writes
each new member's invitation link to a CSV.

A one-time migration, not a sync: running it again only finishes an
interrupted run. What exists is left alone; people a team it made is missing
are added (never anyone disabled here). Later changes in Google don't carry over.

  --google-credentials <file>  Your service account key (domain-wide delegation; pass --admin)
                               or your own Desktop app OAuth client (you sign in as an administrator)
  --admin <email>              The super administrator a service account acts as
  --customer <id>              The Google Workspace customer ID to read (default my_customer:
                               the administrator's own organization)
  --group-settings             Read group posting, moderation, send-as and collaborative inbox settings
                               (needs the apps.groups.settings scope)
  --groups <list|inbox>        What groups that are not collaborative inboxes become (default list)
  --include-suspended          Also import suspended users
  --save-directory <file>      Keep what Google returned, to re-run with --from-directory
  --from-directory <file>      Use a saved directory instead of asking Google
  --invites <file.csv>         Where invitation links go (default openworkspace-invitations.csv)
  --dry-run                    Print the plan and change nothing`;

type ApplyResult = {
  done: number;
  failed: { action: string; error: string }[];
};

const invitationSchema = z.object({
  accessLink: z.object({
    userId: z.string(),
    url: z.string(),
    expiresAt: z.string(),
  }),
});

const createdTeamSchema = z.object({ teamId: z.string() });

/** Ids of what the plan refers to by address or slug, filled in as earlier actions create them. */
type ApplyContext = {
  workspace: Workspace;
  userIds: Map<string, string>;
  failedTeams: Set<string>;
  /** Every team permission there is, for the members the plan adds. */
  teamPermissions: readonly string[];
  aliasTargets?: Map<string, WorkspaceState["mailboxes"][number]>;
  invites?: ReturnType<typeof invitationFile>;
};

function mailboxesByAddress(mailboxes: WorkspaceState["mailboxes"]) {
  return new Map(mailboxes.map((box) => [box.address.toLowerCase(), box]));
}

/** The most members the admin API takes in one team request. */
const TEAM_MEMBERS_PER_REQUEST = 500;

/** A group's members in slices the admin API takes, the first one never empty. */
function memberSlices<T>(members: T[]) {
  const slices: T[][] = [];

  for (
    let start = 0;
    start < members.length;
    start += TEAM_MEMBERS_PER_REQUEST
  ) {
    slices.push(members.slice(start, start + TEAM_MEMBERS_PER_REQUEST));
  }

  return slices;
}

/** The workspace's people, teams and addresses, as the plan reads them. */
async function loadWorkspaceState(workspace: Workspace) {
  const [admin, addresses] = await Promise.all([
    workspace.json("/api/admin/state", adminStateSchema),
    workspace.json("/api/admin/mailboxes", adminMailboxesSchema),
  ]);

  return workspaceState(admin, addresses);
}

/**
 * Resolve the planned memberships after invitations have supplied their
 * user IDs: a member who may send holds every team permission, one who may
 * only read every one but sending.
 */
function teamMembers(
  action: Extract<Action, { memberEmails: string[] }>,
  userIds: Map<string, string>,
  teamPermissions: readonly string[]
) {
  const permissions = action.canSend
    ? [...teamPermissions]
    : teamPermissions.filter((permission) => permission !== SEND_MAIL);

  return action.memberEmails.map((email) => {
    const userId = userIds.get(email);

    if (!userId) throw new Error(`Team member ${email} was not imported`);

    return { userId, permissions };
  });
}

/**
 * Adds members to a team a slice at a time, each request tried again while
 * it may pass; a slice that still fails leaves the team short, and the next
 * run's plan adds who is missing.
 */
async function addTeamMembers(
  workspace: Workspace,
  teamId: string,
  slices: { userId: string; permissions: string[] }[][]
) {
  for (const added of slices) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one request at a time adds a big group's members in order, each within the API's limit
    await sendWithRetry(() =>
      workspace.call(`/api/admin/teams/${teamId}`, {
        method: "PATCH",
        body: { members: { added, removed: [] } },
      })
    );
  }
}

/**
 * A new invitation link for the person under `email`, if they are here and
 * still invited (their invitation was saved, its answer lost), else null.
 */
async function savedInvitationLink(workspace: Workspace, email: string) {
  const state = await loadWorkspaceState(workspace);

  const person = state.users.find((user) => user.email.toLowerCase() === email);

  if (person?.status !== "invited") return null;

  const { accessLink } = await sendWithRetry(() =>
    workspace.json(
      `/api/admin/users/${encodeURIComponent(person.id)}/access-link`,
      invitationSchema,
      { method: "POST" }
    )
  );

  return accessLink;
}

async function applyAction(action: Action, context: ApplyContext) {
  const { workspace, userIds } = context;

  if (
    "teamId" in action &&
    action.teamId &&
    context.failedTeams.has(action.teamId)
  ) {
    throw new Error("Team import is incomplete");
  }

  switch (action.kind) {
    case "invite": {
      const { invites } = context;

      if (!invites) throw new Error("Invitation file was not opened");
      context.aliasTargets = undefined;
      invites.begin(action.name, action.email);
      let accessLink: z.infer<typeof invitationSchema>["accessLink"];

      try {
        ({ accessLink } = await sendWithRetry(() =>
          workspace.json("/api/admin/invitations", invitationSchema, {
            method: "POST",
            body: { name: action.name, email: action.email },
          })
        ));
      } catch (error) {
        if (failureKind(error) === "fatal") {
          invites.clear();
          throw error;
        }

        // The invitation may be saved with its answer lost (the request
        // tried again then finds the address taken): someone here under
        // the address, still invited, gets a new link in its place.
        // A failed lookup clears the marker too, or every later invitation
        // in this run would find it; a rerun asks again.
        let saved: Awaited<ReturnType<typeof savedInvitationLink>>;

        try {
          saved = await savedInvitationLink(workspace, action.email);
        } catch (lookupError) {
          invites.clear();
          throw lookupError;
        }

        if (!saved) {
          invites.clear();
          throw error;
        }

        accessLink = saved;
      }

      userIds.set(action.email, accessLink.userId);
      invites.finish(action.name, action.email, accessLink);
      break;
    }

    case "alias": {
      if (!context.aliasTargets) {
        const state = await loadWorkspaceState(workspace);

        context.aliasTargets = mailboxesByAddress(state.mailboxes);
      }

      const target = context.aliasTargets.get(action.target);
      const ownerUserId = action.teamId ? null : userIds.get(action.target);

      if (
        !target ||
        target.ownerUserId !== ownerUserId ||
        target.teamId !== action.teamId
      ) {
        throw new Error(
          `Alias target ${action.target} was not imported for this owner`
        );
      }

      await workspace.call("/api/admin/mailboxes", {
        method: "POST",
        body: {
          address: action.address,
          displayName: action.displayName,
          ownerUserId,
          teamId: action.teamId,
          delivery: "alias",
          aliasOf: target.id,
        },
      });
      break;
    }

    case "team": {
      const slices = memberSlices(
        teamMembers(action, userIds, context.teamPermissions)
      );

      const [first = [], ...rest] = slices;

      let teamId: string;
      let unsent = rest;

      try {
        ({ teamId } = await sendWithRetry(() =>
          workspace.json("/api/admin/teams", createdTeamSchema, {
            method: "POST",
            body: {
              importId: action.teamId,
              name: action.name,
              slug: action.slug,
              description: action.description,
              everyone: action.everyone,
              members: first,
            },
          })
        ));
      } catch (error) {
        if (!(error instanceof WorkspaceError) || error.status !== 409) {
          throw error;
        }

        // Only our reproducible ID proves that a lost response created this team.
        const state = await loadWorkspaceState(workspace);

        if (!state.teams.some((team) => team.id === action.teamId)) throw error;
        teamId = action.teamId;
        unsent = slices;
      }

      if (teamId !== action.teamId) {
        throw new Error("Update the workspace before importing teams");
      }

      await addTeamMembers(workspace, teamId, unsent);
      break;
    }

    case "team-members": {
      await addTeamMembers(
        workspace,
        action.teamId,
        memberSlices(teamMembers(action, userIds, context.teamPermissions))
      );
      break;
    }

    case "team-mailbox": {
      context.aliasTargets = undefined;
      await workspace.call("/api/admin/mailboxes", {
        method: "POST",
        body: {
          address: action.address,
          displayName: action.displayName,
          ownerUserId: null,
          teamId: action.teamId,
          delivery: action.delivery,
          listPosting: action.listPosting,
        },
      });
      break;
    }

    default: {
      const unexpected: never = action;
      throw new Error(`Unknown plan action ${JSON.stringify(unexpected)}`);
    }
  }
}

/** Carries a plan out through the admin API. Each action stands alone, so a failure skips only it. */
async function applyPlan(
  workspace: Workspace,
  plan: Plan,
  state: WorkspaceState,
  invites: ReturnType<typeof invitationFile> | undefined,
  log: (line: string) => void
) {
  const context: ApplyContext = {
    workspace,
    userIds: new Map(
      state.users.map((user) => [user.email.toLowerCase(), user.id])
    ),
    failedTeams: new Set(),
    teamPermissions: state.teamPermissions,
    aliasTargets: mailboxesByAddress(state.mailboxes),
    invites,
  };

  // Everyone teams have no explicit membership rows to catch a missing invitation.
  const everyoneTeams = new Set([
    ...state.teams.filter((team) => team.everyone).map((team) => team.id),
    ...plan.actions.flatMap((action) =>
      action.kind === "team" && action.everyone ? [action.teamId] : []
    ),
  ]);

  const result: ApplyResult = {
    done: 0,
    failed: [],
  };

  for (const action of plan.actions) {
    const label =
      "email" in action
        ? action.email
        : "address" in action
          ? action.address
          : action.slug;

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the plan is ordered: aliases and teams use the ids of members invited before them, team mailboxes the ids of their teams
      await applyAction(action, context);
      result.done += 1;
      log(`done     ${action.kind} ${label}`);
    } catch (error) {
      if (isSignInFailure(error)) throw error;

      if (action.kind === "invite") {
        for (const id of everyoneTeams) context.failedTeams.add(id);
      }

      if (action.kind === "team" || action.kind === "team-members") {
        context.failedTeams.add(action.teamId);
      }

      const message = error instanceof Error ? error.message : String(error);
      result.failed.push({ action: `${action.kind} ${label}`, error: message });
      log(`failed   ${action.kind} ${label}: ${message}`);
    }
  }

  return result;
}

export async function peopleCommand(args: string[], deps: CliDeps) {
  const { values } = parseCliArgs({
    args,
    options: {
      ...commonOptions,
      "google-credentials": { type: "string" },
      admin: { type: "string" },
      customer: { type: "string" },
      "group-settings": { type: "boolean" },
      groups: { type: "string" },
      "include-suspended": { type: "boolean" },
      "save-directory": { type: "string" },
      "from-directory": { type: "string" },
      invites: { type: "string" },
    },
  });

  if (values.help) {
    console.log(HELP);

    return 0;
  }

  const log = deps.log ?? ((line: string) => console.error(line));
  const groupDelivery = values.groups ?? "list";

  if (groupDelivery !== "list" && groupDelivery !== "inbox") {
    throw new UsageError("--groups is list or inbox");
  }

  let directory: Directory;

  if (values["from-directory"]) {
    const saved = directorySchema.safeParse(
      JSON.parse(readFileSync(values["from-directory"], "utf-8"))
    );

    if (!saved.success) {
      throw new UsageError(
        `${values["from-directory"]} is invalid or outdated. Export it again with --save-directory: ${z.prettifyError(saved.error)}`
      );
    }

    directory = saved.data;
  } else {
    if (!values["google-credentials"]) {
      throw new UsageError("Pass --google-credentials (or --from-directory)");
    }

    const fetchImpl = (input: string, init?: RequestInit) => fetch(input, init);

    const token = await googleAccessToken({
      credentials: JSON.parse(
        readFileSync(values["google-credentials"], "utf-8")
      ),
      admin: values.admin,
      groupSettings: Boolean(values["group-settings"]),
      fetch: fetchImpl,
      openBrowser: deps.openBrowser ?? openInBrowser,
      log,
    });

    directory = await readGoogleDirectory(token, {
      customer: values.customer,
      groupSettings: Boolean(values["group-settings"]),
      fetch: fetchImpl,
    });
    log(
      `Google: ${directory.users.length} users, ${directory.groups.length} groups`
    );

    if (values["save-directory"]) {
      writeFileSync(
        values["save-directory"],
        JSON.stringify(directory, null, 2),
        { mode: 0o600 }
      );
    }
  }

  const workspace = await connect(values, DIRECTORY_SCOPES, deps);

  const state = await loadWorkspaceState(workspace);

  return importDirectory(directory, workspace, state, values, log);
}

export async function importDirectory(
  directory: Directory,
  workspace: Workspace,
  state: WorkspaceState,
  values: {
    "include-suspended"?: boolean;
    groups?: string;
    "dry-run"?: boolean;
    invites?: string;
  },
  log: (line: string) => void
) {
  const plan = planDirectory(directory, state, {
    includeSuspended: Boolean(values["include-suspended"]),
    groupDelivery: values.groups === "inbox" ? "inbox" : "list",
  });

  for (const line of describePlan(plan)) log(line);

  if (values["dry-run"]) {
    log(`Dry run: ${plan.actions.length} changes planned, none made.`);

    reportSourceErrors(plan, log);

    return plan.sourceErrors.length ? 1 : 0;
  }

  const path = values.invites ?? "openworkspace-invitations.csv";

  const invites =
    plan.actions.some((action) => action.kind === "invite") ||
    existsSync(`${path}.pending`)
      ? invitationFile(path, workspace.origin)
      : undefined;

  const pending = invites?.pending();

  if (pending && invites) {
    const link = await savedInvitationLink(workspace, pending.email);

    if (link) invites.finish(pending.name, pending.email, link);
    else invites.clear();
  }

  const result = await applyPlan(workspace, plan, state, invites, log);

  if (invites) {
    log(`Invitation links: ${path}. Send each person their one-time link.`);
  }

  const failed = result.failed.length + plan.sourceErrors.length;
  log(`${result.done} changes made, ${failed} failed.`);
  reportSourceErrors(plan, log);

  return failed ? 1 : 0;
}

/** These addresses can only be retried by reading current settings from Google. */
function reportSourceErrors(plan: Plan, log: (line: string) => void) {
  if (!plan.sourceErrors.length) return;

  log(
    "Incomplete directory. Read the affected groups from Google again to retry:"
  );

  for (const { what, reason } of plan.sourceErrors) log(`  ${what}: ${reason}`);
}
