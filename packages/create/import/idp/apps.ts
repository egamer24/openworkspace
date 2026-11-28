import { readFileSync } from "node:fs";

import { z } from "zod";

import { failureKind, WorkspaceError } from "../workspace.ts";
import type { Workspace } from "../workspace.ts";
import type { ImportedApp } from "./model.ts";

export async function metadataApp(
  workspace: Workspace,
  path: string,
  log: (line: string) => void
) {
  const { draft } = await workspace.json(
    "/api/admin/saml-applications/parse-metadata",
    z.object({
      draft: z.object({
        name: z.string().nullish(),
        entityId: z.string(),
        acsUrl: z.string(),
        nameIdFormat: z.enum(["email", "persistent"]).nullable(),
        requireSignedAuthnRequests: z.boolean(),
        spSigningCertificate: z.string().nullable(),
        warnings: z.array(z.string()),
      }),
    }),
    { method: "POST", body: { xml: readFileSync(path, "utf-8") } }
  );

  for (const warning of draft.warnings) log(warning);

  return {
    kind: "saml",
    name: (draft.name || draft.entityId).slice(0, 80),
    entityId: draft.entityId,
    acsUrl: draft.acsUrl,
    nameIdFormat: draft.nameIdFormat ?? "email",
    requireSignedAuthnRequests: draft.requireSignedAuthnRequests,
    spSigningCertificate: draft.spSigningCertificate,
  } satisfies ImportedApp;
}

type AppPlan = { apps: ImportedApp[]; rejected: string[] };

export const appStateSchema = z.object({
  oidcClients: z.array(z.object({ name: z.string() })),
  samlApplications: z.array(z.object({ entityId: z.string() })),
});

/** Provider assignments and policies require review. Every imported app starts disabled with no access teams. */
export async function planApps(
  workspace: Workspace,
  apps: ImportedApp[],
  state: z.infer<typeof appStateSchema>,
  log: (line: string) => void
) {
  const plan: AppPlan = {
    apps: [],
    rejected: [],
  };

  if (!apps.length) return plan;

  const clients = new Set(state.oidcClients.map((c) => c.name));
  const entities = new Set(state.samlApplications.map((a) => a.entityId));

  for (const source of apps) {
    let name = source.name.trim().slice(0, 80);

    if (source.kind === "oidc") {
      const id =
        source.sourceId.length <= 40
          ? source.sourceId
          : new Bun.CryptoHasher("sha256")
              .update(source.sourceId)
              .digest("hex")
              .slice(0, 16);

      name = `${name.slice(0, 77 - id.length)} (${id})`;
    }

    const app = {
      ...source,
      name: name.length < 2 ? `${name || "SSO"} app` : name,
    };

    if (
      app.kind === "oidc" &&
      [...app.redirectUris, ...(app.logoutUris ?? [])].some((uri) =>
        uri.includes("*")
      )
    ) {
      log(
        `Skipped ${app.name}: configure exact redirect URLs before importing`
      );
      continue;
    }

    const known = app.kind === "oidc" ? clients : entities;
    const key = app.kind === "oidc" ? app.name : app.entityId;

    if (known.has(key)) {
      log(
        `Skipped ${app.name}: ${app.kind === "oidc" ? "OIDC name" : "SAML entity ID"} already in use`
      );
      continue;
    }

    // A dedicated read-only endpoint also fails safely against an older workspace.
    const request = registration(app);

    try {
      // oxlint-disable-next-line no-await-in-loop -- validate in source order
      await workspace.call(`${request.path}/validate`, {
        method: "POST",
        body: request.body,
      });
    } catch (error) {
      if (
        error instanceof WorkspaceError &&
        (error.status === 400 || error.status === 422)
      ) {
        plan.rejected.push(`${app.name}: ${error.message}`);
        continue;
      }

      throw new Error(
        `${app.name}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }

    known.add(key);
    plan.apps.push(app);
  }

  return plan;
}

export async function importApps(
  workspace: Workspace,
  plan: AppPlan,
  dryRun: boolean,
  log: (line: string) => void
) {
  for (const reason of plan.rejected) log(`Skipped ${reason}`);
  let failures = plan.rejected.length;

  if (!plan.apps.length) return failures;

  for (const app of plan.apps) {
    log(
      `${dryRun ? "Would create" : "Creating"} disabled ${app.kind.toUpperCase()} app: ${app.name}`
    );

    if (app.kind === "saml" && app.nameIdWarning) log(`  ${app.nameIdWarning}`);

    if (dryRun) {
      if (app.kind === "oidc") {
        log(
          `  ${app.publicClient ? "Public" : "Confidential"} client · Redirect: ${app.redirectUris.join(", ")}`
        );

        if (app.allowedOrigins?.length) {
          log(`  Browser origins: ${app.allowedOrigins.join(", ")}`);
        }

        if (app.logoutUris?.length) {
          log(`  Post-logout redirect: ${app.logoutUris.join(", ")}`);
        }

        if (app.backchannelLogoutUri) {
          log(`  Back-channel logout: ${app.backchannelLogoutUri}`);
        }
      } else {
        log(
          `  Entity ID: ${app.entityId} · ACS: ${app.acsUrl} · NameID: ${app.nameIdFormat ?? "email"}`
        );
      }

      continue;
    }

    const request = registration(app);

    try {
      // oxlint-disable-next-line no-await-in-loop -- register in source order
      await workspace.call(request.path, {
        method: "POST",
        body: request.body,
      });
    } catch (error) {
      if (failureKind(error) !== "item") throw error;
      failures++;
      log(
        `${app.name}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  log(
    "In Administration → Single sign-on apps, review access teams, claims and signing settings. Update each app's issuer, certificate or client ID. Generate a new secret for confidential clients before enabling them."
  );

  return failures;
}

function registration(app: ImportedApp) {
  const base = { name: app.name, accessTeams: [], enabled: false };

  if (app.kind === "oidc") {
    return {
      path: "/api/admin/oidc-clients",
      body: {
        ...base,
        clientType: app.publicClient ? "public" : "confidential",
        redirectUris: app.redirectUris,
        postLogoutRedirectUris: app.logoutUris ?? [],
        backchannelLogoutUri: app.backchannelLogoutUri,
        allowedOrigins: app.allowedOrigins ?? [],
        allowedScopes: ["openid", "profile", "email"],
        requirePkce: true,
        trusted: false,
      },
    };
  }

  return {
    path: "/api/admin/saml-applications",
    body: {
      ...base,
      entityId: app.entityId,
      acsUrl: app.acsUrl,
      nameIdFormat: app.nameIdFormat ?? "email",
      emailAttributeName: "email",
      nameAttributeName: "name",
      groupsAttributeName: null,
      signResponse: true,
      requireSignedAuthnRequests: app.requireSignedAuthnRequests ?? false,
      spSigningCertificate: app.spSigningCertificate ?? null,
      allowIdpInitiated: false,
    },
  };
}
