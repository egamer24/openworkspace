import * as p from "@clack/prompts";

import { parseCliArgs } from "../args.ts";
import { commonOptions, connect, UsageError } from "../cli.ts";
import type { CliDeps } from "../cli.ts";
import { importDirectory } from "../directory/command.ts";
import {
  adminMailboxesSchema,
  adminStateSchema,
  workspaceState,
} from "../directory/plan.ts";
import { DIRECTORY_SCOPES } from "../protocol.ts";
import { appStateSchema, importApps, metadataApp, planApps } from "./apps.ts";
import { readDirectoryCsv } from "./csv.ts";
import { graphSignIn, readEntra } from "./entra.ts";
import { readKeycloak } from "./keycloak.ts";
import { readOkta } from "./okta.ts";

const HELP = `bunx @open-workspace/create import idp <source> --workspace <url> [--dry-run]
  entra    --tenant <directory ID> --client-id <public client ID>
  okta     --org <HTTPS origin> (OKTA_API_TOKEN or a hidden prompt)
  keycloak --file <realm export including users>
  csv      --file <directory.csv> (header: type,name,email,groups)
  saml     --file <service provider metadata XML>

  --groups <list|inbox>     What groups with an address become (default list)
  --include-suspended      Also import suspended or disabled users
  --invites <file.csv>     Where invitation links go (default openworkspace-invitations.csv)

Invites people, creates teams and imports supported SSO apps disabled. Existing apps are skipped.
See https://openworkspace.dev/docs/migration for source permissions and the SSO cutover.`;

export async function idpCommand(args: string[], deps: CliDeps) {
  const [source, ...rest] = args;

  if (!source || ["--help", "-h"].includes(source)) {
    console.log(HELP);

    return source ? 0 : 1;
  }

  const { values } = parseCliArgs({
    args: rest,
    options: {
      ...commonOptions,
      file: { type: "string" },
      org: { type: "string" },
      tenant: { type: "string" },
      "client-id": { type: "string" },
      invites: { type: "string" },
      groups: { type: "string" },
      "include-suspended": { type: "boolean" },
    },
  });

  if (values.help) {
    console.log(HELP);

    return 0;
  }

  const log = deps.log ?? console.error;
  const fetchImpl = deps.fetch ?? fetch;
  const dry = Boolean(values["dry-run"]);

  const filename = () => {
    if (!values.file) throw new UsageError("Pass --file");

    return values.file;
  };

  if (source === "saml") {
    const path = filename();

    const workspace = await connect(
      values,
      ["people.read", "admin.apps", "offline_access"],
      deps
    );

    const app = await metadataApp(workspace, path, log);
    const state = await workspace.json("/api/admin/state", appStateSchema);
    const planned = await planApps(workspace, [app], state, log);
    const failures = await importApps(workspace, planned, dry, log);

    return failures ? 1 : 0;
  }

  async function readSource() {
    switch (source) {
      case "csv": {
        return readDirectoryCsv(filename());
      }

      case "keycloak": {
        return readKeycloak(filename());
      }

      case "entra": {
        const client = values["client-id"];

        if (!values.tenant || !client) {
          throw new UsageError(
            "Pass --tenant and --client-id for the Entra public client"
          );
        }

        const token = await graphSignIn(values.tenant, client, fetchImpl, log);

        return readEntra(values.tenant, token, fetchImpl);
      }

      case "okta": {
        if (!values.org) {
          throw new UsageError("Pass --org https://your-organization.okta.com");
        }

        let token = process.env.OKTA_API_TOKEN;

        if (!token) {
          if (!process.stdin.isTTY) throw new UsageError("Set OKTA_API_TOKEN");

          const entered = await p.password({
            message: `Read-only API token for ${values.org}`,
          });

          if (p.isCancel(entered) || !entered) {
            throw new UsageError("An Okta API token is required");
          }

          token = entered;
        }

        return readOkta(values.org, token, fetchImpl);
      }

      default: {
        throw new UsageError(HELP);
      }
    }
  }

  const result = await readSource();

  for (const skipped of result.skipped) log(`Skipped ${skipped}`);

  const scopes = result.apps.length
    ? [...DIRECTORY_SCOPES, "admin.apps"]
    : DIRECTORY_SCOPES;

  const workspace = await connect(values, scopes, deps);

  // One read of the state serves both the apps and the directory.
  const [admin, addresses] = await Promise.all([
    workspace.json(
      "/api/admin/state",
      adminStateSchema.extend(appStateSchema.shape)
    ),
    workspace.json("/api/admin/mailboxes", adminMailboxesSchema),
  ]);

  const planned = await planApps(workspace, result.apps, admin, log);
  const state = workspaceState(admin, addresses);

  const failed = await importDirectory(
    result.directory,
    workspace,
    state,
    values,
    log
  );

  const appFailures = await importApps(workspace, planned, dry, log);

  return failed || appFailures ? 1 : 0;
}
