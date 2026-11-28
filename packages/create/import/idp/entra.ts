import { z } from "zod";

import { forEachConcurrent } from "../concurrency.ts";
import { readDirectoryPage } from "../directory/read.ts";
import type { Fetch } from "../oauth.ts";
import { browserOrigins, emptyExport, person, team } from "./model.ts";
import { readPages } from "./pages.ts";

const graph = "https://graph.microsoft.com/v1.0/";
const guid = z.guid();

const userSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  mail: z.string().nullable(),
  userPrincipalName: z.string(),
  userType: z.string().nullable(),
  accountEnabled: z.boolean(),
  proxyAddresses: z.array(z.string()),
});

const groupSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  mail: z.string().nullable(),
  groupTypes: z.array(z.string()),
  proxyAddresses: z.array(z.string()),
});

const platform = z.object({
  redirectUris: z.array(z.string()),
});

function aliases(addresses: string[], primary: string) {
  return addresses.flatMap((value) => {
    const address = value.slice(5);

    return /^smtp:/iu.test(value) &&
      address.toLowerCase() !== primary.toLowerCase()
      ? [address]
      : [];
  });
}

/** Delegated device login for the administrator's public client. Uses no client secret. */
export async function graphSignIn(
  tenant: string,
  client: string,
  fetchImpl: Fetch,
  log: (line: string) => void
) {
  const base = `https://login.microsoftonline.com/${guid.parse(tenant)}/oauth2/v2.0/`;
  const clientId = guid.parse(client);

  const post = (endpoint: string, fields: Record<string, string>) =>
    fetchImpl(base + endpoint, {
      method: "POST",
      body: new URLSearchParams({ client_id: clientId, ...fields }),
    });

  const challenge = await post("devicecode", {
    scope:
      "https://graph.microsoft.com/User.Read.All https://graph.microsoft.com/GroupMember.Read.All https://graph.microsoft.com/Member.Read.Hidden https://graph.microsoft.com/Application.Read.All",
  });

  if (!challenge.ok) {
    throw new Error(
      `Microsoft device sign-in failed (HTTP ${challenge.status}). Enable public client flows on the Entra app.`
    );
  }

  const code = z
    .object({
      message: z.string(),
      device_code: z.string(),
      expires_in: z.number(),
      interval: z.number().optional(),
    })
    .parse(await challenge.json());

  log(code.message);
  let delay = (code.interval ?? 5) * 1000;
  const until = Date.now() + code.expires_in * 1000;

  /* oxlint-disable no-await-in-loop -- Microsoft specifies the polling interval and returns authorization_pending until sign-in */
  while (Date.now() + delay < until) {
    await Bun.sleep(delay);

    const response = await post("token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: code.device_code,
    });

    const token = z
      .object({
        access_token: z.string().optional(),
        error: z.string().optional(),
        error_description: z.string().optional(),
      })
      .parse(await response.json());

    if (response.ok && token.access_token) return token.access_token;

    if (token.error === "slow_down") delay += 5000;
    else if (token.error !== "authorization_pending") {
      throw new Error(token.error_description ?? "Microsoft sign-in failed");
    }
  }

  /* oxlint-enable no-await-in-loop */
  throw new Error("Microsoft sign-in expired. Run the command again.");
}

export async function readEntra(
  tenant: string,
  token: string,
  fetchImpl: Fetch
) {
  const list = <T>(path: string, schema: z.ZodType<T>) =>
    readPages(new URL(path, graph), `Bearer ${token}`, schema, fetchImpl, true);

  const [users, groups, apps, principals] = await Promise.all([
    list(
      "users?$select=id,displayName,mail,userPrincipalName,userType,accountEnabled,proxyAddresses",
      userSchema
    ),
    list(
      "groups?$select=id,displayName,mail,groupTypes,proxyAddresses",
      groupSchema
    ),
    list(
      "applications?$select=appId,displayName,web,spa,publicClient",
      z.object({
        appId: z.string().nullish(),
        displayName: z.string().nullable(),
        web: platform.nullish(),
        spa: platform.nullish(),
        publicClient: platform.nullish(),
      })
    ),
    list(
      "servicePrincipals?$select=appId,displayName,preferredSingleSignOnMode,servicePrincipalNames,replyUrls",
      z.object({
        appId: z.string().nullish(),
        displayName: z.string().nullable(),
        preferredSingleSignOnMode: z.string().nullable(),
        servicePrincipalNames: z.array(z.string()),
        replyUrls: z.array(z.string()),
      })
    ),
  ]);

  const result = emptyExport();
  const ids = new Map<string, string>();

  for (const u of users) {
    if (u.userType === "Guest") continue;
    const email = u.mail || u.userPrincipalName;
    result.directory.users.push(
      person(
        email,
        u.displayName,
        !u.accountEnabled,
        aliases(u.proxyAddresses, email)
      )
    );
    ids.set(u.id, email);
  }

  const entries = groups.map((g) => {
    const group = team(
      `entra:${tenant}:${g.id}`,
      g.displayName,
      g.mail ?? "",
      aliases(g.proxyAddresses, g.mail ?? "")
    );

    ids.set(g.id, group.key ?? group.email);
    result.directory.groups.push(group);

    return { id: g.id, unified: g.groupTypes.includes("Unified"), group };
  });

  await forEachConcurrent(entries, 4, async ({ id, unified, group }) => {
    const path = `groups/${encodeURIComponent(id)}`;

    const members = await list(
      `${path}/members?$select=id`,
      z.object({ id: z.string() })
    );

    group.members = members.flatMap((member) => ids.get(member.id) ?? []);

    if (!group.email && !group.aliases.length) return;

    if (!unified) {
      result.skipped.push(
        `Exchange posting settings for ${group.email || group.name}: review the imported workspace-only posting policy`
      );

      return;
    }

    // Graph exposes this Exchange property only on an individual Microsoft 365 group.
    try {
      const response = await readDirectoryPage(
        fetchImpl,
        new URL(`${path}?$select=allowExternalSenders`, graph).href,
        { headers: { authorization: `Bearer ${token}` }, redirect: "error" }
      );

      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const settings = z
        .object({ allowExternalSenders: z.boolean() })
        .safeParse(await response.json());

      if (!settings.success) {
        throw new Error("allowExternalSenders missing or invalid");
      }

      group.posting = settings.data.allowExternalSenders
        ? "anyone"
        : "workspace";
    } catch (error) {
      group.mailboxReadError = `could not read Microsoft 365 posting settings: ${error instanceof Error ? error.message : String(error)}`;
    }
  });

  const samlPrincipals = principals.filter(
    (p) => p.preferredSingleSignOnMode === "saml"
  );

  const samlIds = new Set(samlPrincipals.flatMap((p) => p.appId ?? []));

  for (const app of apps) {
    if (app.appId && samlIds.has(app.appId)) continue;
    const name = app.displayName || app.appId;

    if (!name) continue;
    const webUris = app.web?.redirectUris ?? [];

    const spaUris = app.spa?.redirectUris ?? [];
    const publicUris = [...spaUris, ...(app.publicClient?.redirectUris ?? [])];

    if (webUris.length && publicUris.length) {
      result.skipped.push(`${name}: mixed public and confidential clients`);
      continue;
    }

    const redirectUris = webUris.length ? webUris : publicUris;

    if (redirectUris.length) {
      result.apps.push({
        kind: "oidc",
        sourceId: app.appId ?? name,
        name,
        publicClient: !webUris.length,
        allowedOrigins: browserOrigins(spaUris),
        redirectUris,
      });
    }
  }

  for (const app of samlPrincipals) {
    const name = app.displayName || app.appId;

    if (!name) continue;

    const names = app.servicePrincipalNames.filter(
      (value) => value.toLowerCase() !== app.appId?.toLowerCase()
    );

    const [entityId] = names;
    const [acsUrl] = app.replyUrls;

    if (
      names.length !== 1 ||
      app.replyUrls.length !== 1 ||
      !entityId ||
      !acsUrl
    ) {
      result.skipped.push(
        `${name}: ambiguous SAML identifiers or reply URLs; import the app's SP metadata`
      );
    } else {
      result.apps.push({
        kind: "saml",
        name,
        entityId,
        acsUrl,
      });
    }
  }

  return result;
}
