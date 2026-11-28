import { readFileSync } from "node:fs";

import { z } from "zod";

import {
  browserOrigin,
  browserOrigins,
  emptyExport,
  person,
  team,
} from "./model.ts";

const text = z.string().nullish();

const groupNode = z.object({
  id: z.string(),
  name: z.string(),
  path: text,
  subGroups: z.array(z.unknown()).default([]),
});

const client = z.object({
  clientId: z.string(),
  name: text,
  protocol: text,
  publicClient: z.boolean().optional(),
  bearerOnly: z.boolean().optional(),
  standardFlowEnabled: z.boolean().optional(),
  frontchannelLogout: z.boolean().optional(),
  redirectUris: z.array(z.string()).default([]),
  webOrigins: z.array(z.string()).default([]),
  rootUrl: text,
  adminUrl: text,
  attributes: z.record(z.string(), z.string()).default({}),
});

const realmSchema = z.object({
  realm: z.string(),
  groups: z.array(groupNode).default([]),
  users: z
    .array(
      z.object({
        email: text,
        username: z.string(),
        firstName: text,
        lastName: text,
        enabled: z.boolean(),
        groups: z.array(z.string()).default([]),
      })
    )
    .default([]),
  clients: z.array(client).default([]),
});

function explicitWebOrigin(value: string) {
  // Keycloak also accepts patterns and "+" (derive origins from redirects).
  if (!/^https?:\/\/[^/\\?#@*\s$]+\/?$/iu.test(value)) return null;

  return browserOrigin(value);
}

function exactClientUrl(value: string, root: string | null | undefined) {
  if (!value || value.includes("*") || value.includes("${")) return null;

  if (URL.canParse(value)) return value;

  if (!root || root.includes("*") || root.includes("${")) return null;

  // Keycloak appends a leading-slash endpoint to the whole client root, including its path.
  if (value.startsWith("/")) {
    const url = root + value;

    return URL.canParse(url) ? url : null;
  }

  return URL.parse(value, root)?.href ?? null;
}

function logoutRedirects(setting: string | undefined, redirects: string[]) {
  const entries = setting?.split(/\s*##\s*/u).filter(Boolean) ?? [];

  // An unset value or "+" inherits login redirects. A leading "-" disables returns.
  if (!entries.length) return redirects;

  if (entries[0] === "-") return [];

  return entries.flatMap((entry) => (entry === "+" ? redirects : [entry]));
}

function nameIdWarning(format: string | undefined) {
  if (format === "email") return undefined;

  if (format === "persistent") {
    return "OpenWorkspace issues new persistent NameIDs. Check how this app links existing accounts before enabling sign-in.";
  }

  const source = format
    ? `Keycloak's configured NameID format is "${format}".`
    : "Keycloak defaults to the username when the app requests no NameID format.";

  return `${source} OpenWorkspace will send the user's email. Check how this app links existing accounts before enabling sign-in.`;
}

export function readKeycloak(filename: string) {
  const realm = realmSchema.parse(JSON.parse(readFileSync(filename, "utf-8")));
  const result = emptyExport();
  const groups = new Map<string, ReturnType<typeof team>>();

  function addGroup(g: z.infer<typeof groupNode>, parentPath: string) {
    const key = g.path || `${parentPath}/${g.name}`;
    const group = team(`keycloak:${realm.realm}:${g.id}`, g.name);
    groups.set(key, group);
    result.directory.groups.push(group);
    groups.get(parentPath)?.members.push(group.key ?? group.email);

    for (const child of g.subGroups) addGroup(groupNode.parse(child), key);
  }

  for (const g of realm.groups) addGroup(g, "");

  for (const u of realm.users) {
    if (!u.email) {
      result.skipped.push(`${u.username}: no email`);
      continue;
    }

    result.directory.users.push(
      person(
        u.email,
        [u.firstName, u.lastName].filter(Boolean).join(" "),
        !u.enabled
      )
    );

    for (const path of u.groups) {
      const group = groups.get(path);

      if (group) group.members.push(u.email);
      else result.skipped.push(`${u.username}: missing group ${path}`);
    }
  }

  const builtins = new Set([
    "account",
    "account-console",
    "admin-cli",
    "broker",
    "realm-management",
    "security-admin-console",
  ]);

  for (const app of realm.clients) {
    if (builtins.has(app.clientId)) continue;
    const name = app.name || app.clientId;

    if (
      app.protocol === "openid-connect" &&
      !app.bearerOnly &&
      app.standardFlowEnabled !== false &&
      app.redirectUris.length
    ) {
      const resolveUrl = (uri: string) => exactClientUrl(uri, app.rootUrl);
      const urls = app.redirectUris.map(resolveUrl);

      const logout = logoutRedirects(
        app.attributes["post.logout.redirect.uris"],
        app.redirectUris
      ).map(resolveUrl);

      const backchannel =
        !app.frontchannelLogout && app.attributes["backchannel.logout.url"];

      const backchannelLogoutUri = backchannel
        ? resolveUrl(backchannel)
        : undefined;

      if (
        !urls.every((uri) => uri !== null) ||
        !logout.every((uri) => uri !== null)
      ) {
        result.skipped.push(
          `${name}: configure exact redirect URLs before importing`
        );
      } else if (backchannelLogoutUri === null) {
        result.skipped.push(
          `${name}: configure an exact back-channel logout URL before importing`
        );
      } else {
        const allowedOrigins = new Set<string>();

        for (const value of app.webOrigins) {
          if (value === "+") {
            for (const origin of browserOrigins(urls)) {
              allowedOrigins.add(origin);
            }

            continue;
          }

          const origin = explicitWebOrigin(value);

          if (origin) {
            allowedOrigins.add(origin);
          } else {
            result.skipped.push(
              `${name}: review unsupported web origin ${value}`
            );
          }
        }

        result.apps.push({
          allowedOrigins: [...allowedOrigins],
          kind: "oidc",
          sourceId: app.clientId,
          name,
          redirectUris: urls,
          logoutUris: [...new Set(logout)],
          backchannelLogoutUri,
          publicClient: app.publicClient === true,
        });
      }
    } else if (
      app.protocol === "saml" &&
      (app.attributes.saml_assertion_consumer_url_post || app.adminUrl)
    ) {
      // Keycloak exports the certificate body. The workspace validates the PEM,
      // including rejecting a missing certificate when signatures are required.
      const certificate = app.attributes["saml.signing.certificate"]?.trim();
      const format = app.attributes.saml_name_id_format;

      result.apps.push({
        kind: "saml",
        name,
        entityId: app.clientId,
        nameIdFormat: format === "persistent" ? "persistent" : "email",
        nameIdWarning: nameIdWarning(format),
        requireSignedAuthnRequests:
          app.attributes["saml.client.signature"] === "true",
        spSigningCertificate:
          certificate && !certificate.startsWith("-----BEGIN CERTIFICATE-----")
            ? `-----BEGIN CERTIFICATE-----\n${certificate}\n-----END CERTIFICATE-----`
            : certificate || null,
        acsUrl:
          app.attributes.saml_assertion_consumer_url_post || app.adminUrl || "",
      });
    } else result.skipped.push(`${name}: no supported sign-in endpoints`);
  }

  return result;
}
