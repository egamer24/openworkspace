import { applyDeclaredSsoApps } from "./sso/declared-apps";
import { applyDeclaredTeams } from "./teams/declared";
import { applyDeclaredWebhooks } from "./webhooks/declared";

/**
 * Applies the teams, SSO apps and webhooks alchemy.run.ts declares: when the
 * deploy asks (deploy-routes.ts), and once the first administrator exists,
 * who owns them.
 */
export async function applyDeclarations(env: Env) {
  // Teams first: an app's access names them.
  const teams = await applyDeclaredTeams(env);
  const apps = await applyDeclaredSsoApps(env);
  const webhooks = await applyDeclaredWebhooks(env);

  for (const problem of [
    ...teams.problems,
    ...apps.problems,
    ...webhooks.problems,
  ]) {
    console.error(`A declaration in alchemy.run.ts didn't apply: ${problem}`);
  }

  return { teams, apps, webhooks };
}
