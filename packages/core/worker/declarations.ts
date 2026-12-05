import { applyDeclaredSsoApps } from "./sso/declared-apps";
import { applyDeclaredWebhooks } from "./webhooks/declared";

/**
 * Applies the SSO apps and webhooks alchemy.run.ts declares: when the
 * deploy asks (deploy-routes.ts), and once the first administrator exists,
 * who owns them.
 */
export async function applyDeclarations(env: Env) {
  // Apps first: a webhook's events may be about what an app's team holds.
  const apps = await applyDeclaredSsoApps(env);
  const webhooks = await applyDeclaredWebhooks(env);

  for (const problem of [...apps.problems, ...webhooks.problems]) {
    console.error(`A declaration in alchemy.run.ts didn't apply: ${problem}`);
  }

  return { apps, webhooks };
}
