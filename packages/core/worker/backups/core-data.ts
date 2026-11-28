import { and, asc, eq, isNull } from "drizzle-orm";
import type { Context } from "hono";
import { z } from "zod";

import type { CoreBackup } from "../../shared/backup-schema";
import {
  acsUrlSchema,
  originSchema,
  oidcRedirectUriSchema,
  samlAttributeNameSchema,
  samlEntityIdSchema,
  serverCallbackUrlSchema,
} from "../../shared/sso-fields";
import { workspaceLogo } from "../../shared/workspace";
import { createMailboxAddress } from "../admin/mailbox-routes";
import { createPerson } from "../admin/people-routes";
import { teamInputSchema } from "../admin/schemas";
import { createTeam } from "../admin/team-routes";
import { actsAsAdministrator, can } from "../auth/permissions";
import { createDb } from "../db/client";
import type { Database } from "../db/client";
import { mailboxAddressSql } from "../db/mailboxes";
import {
  mailboxes,
  oidcClientAccessTeams,
  oidcClients,
  samlApplicationAccessTeams,
  samlApplications,
  settings,
  teamMembers,
  teams,
  users,
  webhookEndpoints,
} from "../db/schema";
import type { AppEnv } from "../env";
import { mailboxAddressParts } from "../lib/ids";
import { describeIssues } from "../lib/issues";
import { newImageKey, sniffImageType, storeImage } from "../lib/stored-image";
import { workspaceWebhookEvents } from "../modules";
import { savedSamlAppStatements } from "../saml/app-statements";
import { accessTeamStatements } from "../sso/access-team-statements";
import { oidcScopesProblem, samlCertificate } from "../sso/app-checks";
import { webhookEndpointInputSchema } from "../webhooks/schemas";
import {
  createWebhookEndpoint,
  WebhookEndpointLimitError,
  WebhookMailboxError,
} from "../webhooks/service";
import {
  loadBranding,
  LOGO_ID_KEY,
  logoObjectKey,
  NAME_KEY,
} from "../workspace-branding";
import { backedUpPeople } from "./people";

/**
 * core.json of a snapshot: what sets the workspace up again. Sessions,
 * passkeys, tokens, OIDC client secrets, webhook signing secrets and SCIM
 * tokens are never selected. Apps and webhooks declared in alchemy.run.ts
 * are left out: the deploy declares them again.
 */

export async function coreBackup(env: Env, db: Database) {
  const [
    people,
    teamRows,
    memberRows,
    addresses,
    oidc,
    oidcTeams,
    saml,
    samlTeams,
    webhooks,
    branding,
  ] = await Promise.all([
    db
      .select({
        id: users.id,
        name: users.name,
        role: users.role,
        status: users.status,
        permissions: users.permissions,
      })
      .from(users)
      .orderBy(asc(users.id)),
    db
      .select({
        id: teams.id,
        name: teams.name,
        slug: teams.slug,
        description: teams.description,
        everyone: teams.everyone,
      })
      .from(teams)
      .orderBy(asc(teams.id)),
    db
      .select({
        teamId: teamMembers.teamId,
        userId: teamMembers.userId,
        canSend: teamMembers.canSend,
      })
      .from(teamMembers),
    db
      .select({
        id: mailboxes.id,
        address: mailboxAddressSql,
        displayName: mailboxes.displayName,
        ownerUserId: mailboxes.ownerUserId,
        teamId: mailboxes.teamId,
        delivery: mailboxes.delivery,
        aliasOf: mailboxes.aliasOf,
        forwardTo: mailboxes.forwardTo,
        catchAll: mailboxes.catchAll,
        listPosting: mailboxes.listPosting,
        isPrimary: mailboxes.isPrimary,
      })
      .from(mailboxes)
      .orderBy(asc(mailboxes.id)),
    db
      .select({
        id: oidcClients.id,
        name: oidcClients.name,
        clientType: oidcClients.clientType,
        redirectUris: oidcClients.redirectUris,
        postLogoutRedirectUris: oidcClients.postLogoutRedirectUris,
        backchannelLogoutUri: oidcClients.backchannelLogoutUri,
        allowedOrigins: oidcClients.allowedOrigins,
        allowedScopes: oidcClients.allowedScopes,
        trusted: oidcClients.trusted,
        enabled: oidcClients.enabled,
        requirePkce: oidcClients.requirePkce,
      })
      .from(oidcClients)
      // Self-registered MCP clients register again.
      .where(
        and(
          eq(oidcClients.registration, "admin"),
          isNull(oidcClients.managedBy)
        )
      ),
    db.select().from(oidcClientAccessTeams),
    db
      .select({
        id: samlApplications.id,
        name: samlApplications.name,
        entityId: samlApplications.entityId,
        acsUrl: samlApplications.acsUrl,
        nameIdFormat: samlApplications.nameIdFormat,
        emailAttributeName: samlApplications.emailAttributeName,
        nameAttributeName: samlApplications.nameAttributeName,
        groupsAttributeName: samlApplications.groupsAttributeName,
        signResponse: samlApplications.signResponse,
        requireSignedAuthnRequests: samlApplications.requireSignedAuthnRequests,
        spSigningCertificate: samlApplications.spSigningCertificate,
        allowIdpInitiated: samlApplications.allowIdpInitiated,
        firstNameAttributeName: samlApplications.firstNameAttributeName,
        lastNameAttributeName: samlApplications.lastNameAttributeName,
        enabled: samlApplications.enabled,
      })
      .from(samlApplications)
      .where(isNull(samlApplications.managedBy)),
    db.select().from(samlApplicationAccessTeams),
    db
      .select({
        id: webhookEndpoints.id,
        name: webhookEndpoints.name,
        url: webhookEndpoints.url,
        events: webhookEndpoints.events,
        mailboxIds: webhookEndpoints.mailboxIds,
      })
      .from(webhookEndpoints)
      .where(isNull(webhookEndpoints.managedBy)),
    loadBranding(db),
  ]);

  const logo = branding.logoId
    ? await env.MEDIA.get(logoObjectKey(branding.logoId))
    : null;

  return {
    version: 4 as const,
    people,
    teams: teamRows.map((team) => ({
      ...team,
      members: memberRows
        .filter((member) => member.teamId === team.id)
        .map(({ userId, canSend }) => ({ userId, canSend })),
    })),
    addresses,
    ssoApps: {
      oidc: oidc.map((client) => ({
        ...client,
        accessTeams: oidcTeams
          .filter((row) => row.clientId === client.id)
          .map(({ teamId, sentAs }) => ({ teamId, sentAs })),
      })),
      saml: saml.map((app) => ({
        ...app,
        accessTeams: samlTeams
          .filter((row) => row.applicationId === app.id)
          .map(({ teamId, sentAs }) => ({ teamId, sentAs })),
      })),
    },
    webhooks,
    branding: {
      name: branding.name,
      logo: logo ? new Uint8Array(await logo.arrayBuffer()).toBase64() : null,
    },
  } satisfies CoreBackup;
}

/** A backed-up team's own fields, as the team editor takes them. */
const teamFieldsSchema = teamInputSchema.omit({ members: true });

/** The fields of a backed-up OIDC app the admin API checks. */
const restorableOidcClient = z.object({
  redirectUris: z.array(oidcRedirectUriSchema).min(1),
  postLogoutRedirectUris: z.array(oidcRedirectUriSchema),
  allowedOrigins: z.array(originSchema),
  backchannelLogoutUri: serverCallbackUrlSchema.nullable(),
});

/** The fields of a backed-up SAML app the admin API checks. */
const restorableSamlApp = z.object({
  entityId: samlEntityIdSchema,
  acsUrl: acsUrlSchema,
  emailAttributeName: samlAttributeNameSchema,
  nameAttributeName: samlAttributeNameSchema,
  groupsAttributeName: samlAttributeNameSchema.nullable(),
  firstNameAttributeName: samlAttributeNameSchema.nullable(),
  lastNameAttributeName: samlAttributeNameSchema.nullable(),
});

/**
 * Puts core.json back: people (invited again, since passkeys can't be
 * restored), teams, addresses (with new ids), SSO apps, webhooks and
 * branding. Anything that exists, by id or by its unique name (an address,
 * a team's handle, a SAML entity id), is left as it is, so running it
 * again finishes one that stopped partway.
 *
 * Each row goes through what the admin API checks and writes with, as far
 * as this request may go there: people and their addresses need
 * `manage_people`, teams and theirs `manage_teams` (members through
 * `changeMembership`), webhooks `manage_webhooks` (an HTTPS URL, events
 * this workspace sends), SSO apps `manage_apps`; roles, permissions and
 * apps also need an administrator's `admin.access`. A person comes back
 * with their primary address through `createPerson`, as an invitation, or
 * not at all; other addresses go through `createMailboxAddress` (the
 * workspace's domains, one inbox catch-all a domain, forwards outside only,
 * aliases of the same owner). A row it wouldn't take is left out; people
 * left out are listed in `skipped`. Restored webhooks get a new signing secret and
 * stay off; restored confidential OIDC clients have no secret until one is
 * rotated.
 */
export async function restoreCoreBackup(
  c: Context<AppEnv>,
  backup: CoreBackup
) {
  const { env } = c;
  const db = createDb(env.DB);
  const actorUserId = c.get("user").id;
  const access = actsAsAdministrator(c);

  const may = {
    people: can(c, "manage_people"),
    teams: can(c, "manage_teams"),
    webhooks: can(c, "manage_webhooks"),
    apps: can(c, "manage_apps") && access,
  };

  const [userRows, teamRows, addressRows, oidcRows, samlRows, webhookRows] =
    await Promise.all([
      db.select({ id: users.id }).from(users),
      db.select({ id: teams.id, slug: teams.slug }).from(teams),
      db
        .select({
          id: mailboxes.id,
          address: mailboxAddressSql,
          domain: mailboxes.domain,
          ownerUserId: mailboxes.ownerUserId,
          isPrimary: mailboxes.isPrimary,
          catchAll: mailboxes.catchAll,
        })
        .from(mailboxes),
      db.select({ id: oidcClients.id }).from(oidcClients),
      db
        .select({
          id: samlApplications.id,
          entityId: samlApplications.entityId,
        })
        .from(samlApplications),
      db.select({ id: webhookEndpoints.id }).from(webhookEndpoints),
    ]);

  const taken = new Set([
    ...userRows.map((row) => row.id),
    ...teamRows.flatMap((row) => [row.id, `slug:${row.slug}`]),
    ...addressRows.flatMap((row) => [row.id, `address:${row.address}`]),
    ...oidcRows.map((row) => row.id),
    ...samlRows.flatMap((row) => [row.id, `entity:${row.entityId}`]),
    ...webhookRows.map((row) => row.id),
  ]);

  const primaryOf = new Map(
    backup.addresses.flatMap((address) =>
      address.isPrimary && address.ownerUserId
        ? [[address.ownerUserId, address]]
        : []
    )
  );

  const existingByAddress = new Map(
    addressRows.map((row) => [row.address, row])
  );

  // A person whose primary address is taken is someone already here, or
  // was replaced at it: they don't come back.
  const people = may.people
    ? backup.people.filter(
        (person) =>
          !taken.has(person.id) &&
          !taken.has(`address:${primaryOf.get(person.id)?.address}`)
      )
    : [];

  // Who each backed-up person is here, as every module's restore decides
  // it too; someone restored now keeps their id.
  const here = await backedUpPeople(db);

  const personId = (backupId: string) =>
    here({ id: backupId, address: primaryOf.get(backupId)?.address ?? null }) ??
    backupId;

  /** What the backup holds that this restore leaves out, and why. */
  const skipped: string[] = [];

  // A new id, so a module never finds what it kept for a deleted address
  // under the restored one (mail's Durable Object, say).
  const mailboxIds = new Map<string, string>();

  // A domain that has a catch-all here keeps it: the restored one comes
  // back as an ordinary address.
  const catchAllDomains = new Set(
    addressRows.filter((row) => row.catchAll).map((row) => row.domain)
  );

  const restoredPeople = new Set<string>();

  // ponytail: a person, a team, an address, a webhook at a time, as the
  // admin API writes them, which fits a workspace of some hundreds of people.
  for (const person of people) {
    const primary = primaryOf.get(person.id);

    if (!primary) {
      skipped.push(`person ${person.name}: no primary address in the backup`);
      continue;
    }

    const { domain } = mailboxAddressParts(primary.address);
    const catchAll = primary.catchAll && !catchAllDomains.has(domain);

    // oxlint-disable-next-line eslint/no-await-in-loop -- one person at a time, as invitations write them
    const created = await createPerson(
      env,
      db,
      {
        userId: person.id,
        name: person.name,
        email: primary.address,
        role: access ? person.role : "member",
        status: person.status === "disabled" ? "disabled" : "invited",
        permissions: access ? person.permissions : [],
        displayName: primary.displayName,
        catchAll,
        createdByUserId: actorUserId,
      },
      []
    );

    if ("refusal" in created) {
      skipped.push(
        `person ${person.name} <${primary.address}>: ${created.refusal}`
      );
      continue;
    }

    restoredPeople.add(person.id);
    mailboxIds.set(primary.id, created.mailboxId);

    if (catchAll) catchAllDomains.add(domain);
  }

  const userIds = new Set([
    ...userRows.map((row) => row.id),
    ...restoredPeople,
  ]);

  const newTeams = may.teams
    ? backup.teams.filter(
        (team) => !taken.has(team.id) && !taken.has(`slug:${team.slug}`)
      )
    : [];

  const restoredTeams = new Set<string>();

  for (const { id: teamId, members, ...team } of newTeams) {
    // The team's fields as the editor checks them; its members as many as
    // it had (the editor's limit is for one change by hand), each once.
    const fields = teamFieldsSchema.safeParse(team);

    if (!fields.success) {
      skipped.push(`team ${team.slug}: ${describeIssues(fields.error.issues)}`);
      continue;
    }

    const memberIds = new Map(
      members.map((member) => {
        const userId = personId(member.userId);

        return [userId, { userId, canSend: member.canSend }];
      })
    );

    const missing = [...memberIds.keys()].filter(
      (userId) => !userIds.has(userId)
    );

    // A retry preserves existing teams, so only create one with its full membership.
    if (missing.length) {
      skipped.push(
        `team ${team.slug}: ${missing.length} member(s) still need to be restored`
      );
      continue;
    }

    // A handle taken meanwhile is a refusal too.
    // oxlint-disable-next-line eslint/no-await-in-loop -- one team at a time, as the admin API writes them
    const refusal = await createTeam(c, db, teamId, {
      ...fields.data,
      members: [...memberIds.values()],
    });

    if (refusal) skipped.push(`team ${team.slug}: ${refusal.message}`);
    else restoredTeams.add(teamId);
  }

  const teamIds = new Set([...teamRows.map((row) => row.id), ...restoredTeams]);

  // Aliases last, after what they deliver into.
  const order = (address: CoreBackup["addresses"][number]) =>
    address.delivery === "alias" ? 1 : 0;

  const candidates = backup.addresses
    .map((address) => ({
      ...address,
      ownerUserId: address.ownerUserId && personId(address.ownerUserId),
    }))
    .filter(
      (address) =>
        // A restored person's primary came back with them.
        !mailboxIds.has(address.id) &&
        !taken.has(address.id) &&
        !taken.has(`address:${address.address}`) &&
        (address.ownerUserId
          ? may.people && userIds.has(address.ownerUserId)
          : may.teams && teamIds.has(address.teamId ?? ""))
    )
    .toSorted((a, b) => order(a) - order(b));

  const backupAddress = new Map(
    backup.addresses.map((address) => [address.id, address.address])
  );

  for (const { id: backupId, address, aliasOf, ...mailbox } of candidates) {
    const { domain } = mailboxAddressParts(address);
    const catchAll = mailbox.catchAll && !catchAllDomains.has(domain);

    // oxlint-disable-next-line eslint/no-await-in-loop -- in order: an alias after what it delivers into
    const created = await createMailboxAddress(
      env,
      db,
      {
        address,
        displayName: mailbox.displayName,
        ownerUserId: mailbox.ownerUserId,
        teamId: mailbox.ownerUserId ? null : mailbox.teamId,
        delivery: mailbox.delivery,
        listPosting: mailbox.listPosting,
        // What it delivers into: restored alongside it, or already here
        // at that address (the writer checks it is the same owner's).
        aliasOf: aliasOf
          ? (mailboxIds.get(aliasOf) ??
            existingByAddress.get(backupAddress.get(aliasOf) ?? "")?.id ??
            null)
          : null,
        forwardTo: mailbox.forwardTo,
        catchAll,
      },
      actorUserId
    );

    if ("refusal" in created) {
      skipped.push(`address ${address}: ${created.refusal}`);
      continue;
    }

    mailboxIds.set(backupId, created.mailboxId);

    if (catchAll) catchAllDomains.add(domain);
  }

  function skipApp(name: string, reason: string) {
    skipped.push(`SSO app ${name}: ${reason}`);

    return false;
  }

  function hasAccessTeams(app: {
    name: string;
    accessTeams: { teamId: string }[];
  }) {
    if (app.accessTeams.every((row) => teamIds.has(row.teamId))) return true;

    return skipApp(app.name, "missing access team");
  }

  const oidc = (may.apps ? backup.ssoApps.oidc : []).filter((client) => {
    if (taken.has(client.id)) return false;
    const fields = restorableOidcClient.safeParse(client);

    if (!fields.success) {
      return skipApp(client.name, describeIssues(fields.error.issues));
    }

    const problem = oidcScopesProblem(client.allowedScopes);

    return problem ? skipApp(client.name, problem) : hasAccessTeams(client);
  });

  const saml = (may.apps ? backup.ssoApps.saml : []).flatMap((app) => {
    if (taken.has(app.id) || taken.has(`entity:${app.entityId}`)) return [];
    const fields = restorableSamlApp.safeParse(app);

    if (!fields.success) {
      skipApp(app.name, describeIssues(fields.error.issues));

      return [];
    }

    const checked = samlCertificate(app);

    if ("problem" in checked) {
      skipApp(app.name, checked.problem);

      return [];
    }

    return hasAccessTeams(app)
      ? [{ ...app, spSigningCertificate: checked.certificate }]
      : [];
  });

  const appStatements = [
    ...oidc.flatMap(({ accessTeams: appTeams, ...client }) => [
      db.insert(oidcClients).values({
        ...client,
        enabled: client.clientType === "public" && client.enabled,
        createdByUserId: actorUserId,
      }),
      ...accessTeamStatements(
        db,
        { protocol: "oidc", id: client.id },
        appTeams
      ),
    ]),
    ...saml.flatMap(({ accessTeams: appTeams, ...app }) =>
      savedSamlAppStatements(
        db,
        { ...app, createdByUserId: actorUserId },
        appTeams
      )
    ),
  ];

  const [firstApp, ...otherApps] = appStatements;

  if (firstApp) await db.batch([firstApp, ...otherApps]);

  const events = new Set(Object.keys(workspaceWebhookEvents()));
  let webhooks = 0;

  for (const webhook of may.webhooks ? backup.webhooks : []) {
    if (taken.has(webhook.id)) continue;

    // As the admin API takes one; off until an administrator rotates the
    // secret and turns it on.
    const targets = webhook.mailboxIds.flatMap((mailboxId) => {
      const target =
        mailboxIds.get(mailboxId) ??
        existingByAddress.get(backupAddress.get(mailboxId) ?? "")?.id;

      return target ? [target] : [];
    });

    if (targets.length !== webhook.mailboxIds.length) {
      skipped.push(`webhook ${webhook.name}: missing mailbox`);
      continue;
    }

    const input = webhookEndpointInputSchema.safeParse({
      name: webhook.name,
      url: webhook.url,
      events: webhook.events.filter((event) => events.has(event)),
      mailboxIds: targets,
      enabled: false,
    });

    if (!input.success) {
      skipped.push(
        `webhook ${webhook.name}: ${describeIssues(input.error.issues)}`
      );
      continue;
    }

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one at a time: the endpoint limit counts each one written before it
      await createWebhookEndpoint(db, actorUserId, input.data, webhook.id);
      webhooks += 1;
    } catch (error) {
      if (
        !(error instanceof WebhookMailboxError) &&
        !(error instanceof WebhookEndpointLimitError)
      ) {
        throw error;
      }

      skipped.push(`webhook ${webhook.name}: ${error.message}`);
    }
  }

  return {
    restored: {
      people: restoredPeople.size,
      teams: restoredTeams.size,
      addresses: mailboxIds.size,
      ssoApps: oidc.length + saml.length,
      webhooks,
      branding: await restoreBranding(env, db, backup.branding),
    },
    skipped,
    clientsNeedingSecret: oidc
      .filter((client) => client.clientType === "confidential")
      .map((client) => client.name),
  };
}

/** The name and logo, where the workspace has none. */
async function restoreBranding(
  env: Env,
  db: Database,
  backup: CoreBackup["branding"]
) {
  const current = await loadBranding(db);
  let restored = false;

  if (backup.name && !current.name) {
    await db
      .insert(settings)
      .values({ key: NAME_KEY, value: backup.name })
      .onConflictDoNothing();
    restored = true;
  }

  if (backup.logo && !current.logoId) {
    const bytes = Uint8Array.fromBase64(backup.logo);

    const type = sniffImageType(bytes, workspaceLogo.types);

    if (type && bytes.byteLength <= workspaceLogo.maxBytes) {
      const logoId = newImageKey();
      await storeImage(env, logoObjectKey(logoId), bytes.buffer, type);
      await db
        .insert(settings)
        .values({ key: LOGO_ID_KEY, value: logoId })
        .onConflictDoNothing();
      restored = true;
    }
  }

  return restored;
}
