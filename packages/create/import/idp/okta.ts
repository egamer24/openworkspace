import { z } from "zod";

import { forEachConcurrent } from "../concurrency.ts";
import type { Fetch } from "../oauth.ts";
import { browserOrigins, emptyExport, person, team } from "./model.ts";
import { readPages } from "./pages.ts";

const profile = z.object({
  firstName: z.string().nullish(),
  lastName: z.string().nullish(),
  email: z.string(),
});

const appSchema = z.object({
  id: z.string(),
  label: z.string(),
  signOnMode: z.string(),
  settings: z
    .object({
      signOn: z
        .object({
          audience: z.string().nullish(),
          audienceOverride: z.string().nullish(),
          ssoAcsUrlOverride: z.string().nullish(),
          allowMultipleAcsEndpoints: z.boolean().nullish(),
          ssoAcsUrl: z.string().nullish(),
        })
        .nullish(),
      oauthClient: z
        .object({
          redirect_uris: z.array(z.string()).nullish(),
          post_logout_redirect_uris: z.array(z.string()).nullish(),
          application_type: z.string().nullish(),
        })
        .nullish(),
    })
    .nullish(),
  credentials: z
    .object({
      oauthClient: z
        .object({ token_endpoint_auth_method: z.string().nullish() })
        .nullish(),
    })
    .nullish(),
});

export async function readOkta(org: string, token: string, fetchImpl: Fetch) {
  const origin = new URL(org);

  if (
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  ) {
    throw new Error("Enter the HTTPS origin of your Okta organization.");
  }

  const list = <T>(path: string, schema: z.ZodType<T>) =>
    readPages(
      new URL(`/api/v1/${path}`, origin),
      `SSWS ${token}`,
      schema,
      fetchImpl,
      false
    );

  const [users, groups, apps] = await Promise.all([
    list(
      "users?limit=200",
      z.object({ id: z.string(), profile, status: z.string() })
    ),
    list(
      "groups?limit=200",
      z.object({
        id: z.string(),
        type: z.string(),
        profile: z.object({ name: z.string() }),
      })
    ),
    list("apps?limit=200", appSchema),
  ]);

  const result = emptyExport();
  const emails = new Map<string, string>();

  for (const u of users) {
    emails.set(u.id, u.profile.email);
    result.directory.users.push(
      person(
        u.profile.email,
        [u.profile.firstName, u.profile.lastName].filter(Boolean).join(" "),
        // Locked out, a password expired or being recovered: still people
        // who work here.
        ["SUSPENDED", "DEPROVISIONED"].includes(u.status)
      )
    );
  }

  const entries = groups
    .filter((g) => g.type !== "BUILT_IN")
    .map((g) => {
      const group = team(`okta:${origin.host}:${g.id}`, g.profile.name);
      result.directory.groups.push(group);

      return { id: g.id, group };
    });

  await forEachConcurrent(entries, 4, async ({ id, group }) => {
    const members = await list(
      `groups/${encodeURIComponent(id)}/users?limit=200`,
      z.object({ id: z.string() })
    );

    group.members = members.flatMap((u) => emails.get(u.id) ?? []);
  });

  for (const app of apps) {
    const oidc = app.settings?.oauthClient;
    const saml = app.settings?.signOn;

    if (app.signOnMode === "OPENID_CONNECT" && oidc?.redirect_uris?.length) {
      result.apps.push({
        kind: "oidc",
        sourceId: app.id,
        name: app.label,
        redirectUris: oidc.redirect_uris,
        logoutUris: oidc.post_logout_redirect_uris ?? [],
        allowedOrigins:
          oidc.application_type === "browser"
            ? browserOrigins(oidc.redirect_uris)
            : undefined,
        publicClient: app.credentials?.oauthClient?.token_endpoint_auth_method
          ? app.credentials.oauthClient.token_endpoint_auth_method === "none"
          : ["browser", "native"].includes(oidc.application_type ?? ""),
      });
    } else if (
      app.signOnMode === "SAML_2_0" &&
      saml?.audience &&
      saml.ssoAcsUrl &&
      !saml.allowMultipleAcsEndpoints &&
      !saml.audienceOverride &&
      !saml.ssoAcsUrlOverride
    ) {
      result.apps.push({
        kind: "saml",
        name: app.label,
        entityId: saml.audience,
        acsUrl: saml.ssoAcsUrl,
      });
    } else {
      result.skipped.push(
        `${app.label}: no portable ${app.signOnMode} settings`
      );
    }
  }

  return result;
}
