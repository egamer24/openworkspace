# Deploy

OpenWorkspace runs in your own Cloudflare account. One command creates a
project and deploys it.

## What you need

- Bun, or a macOS or Linux shell to install it
- A Cloudflare account on the Workers Paid plan
- Each mail domain added to that account as a zone. The app's hostname must be
  in one of those zones too.

## Create and deploy

On macOS or Linux, run the installer. It offers to install Bun if you don't
have it.

```sh
curl -fsSL https://openworkspace.dev/install.sh | sh
```

If you have Bun, you can run the same wizard directly:

```sh
bun create @open-workspace
```

The wizard asks for:

1. A project name. It creates the folder (for example `acme-workspace/`).
2. A Cloudflare sign-in. If a browser opens, choose **OAuth** and **All
   Scopes**, then approve. An existing Alchemy login is reused.
3. The Cloudflare account, if you have more than one.
4. Your mail domains. If you pick several, you also choose the primary one.
5. The app's hostname. The default is `workspace.<primary domain>`.
6. An AI provider: Cloudflare AI Gateway, OpenAI, Anthropic, or none. OpenAI
   and Anthropic need an API key, unless `OPENAI_API_KEY` or
   `ANTHROPIC_API_KEY` is already set.

Then it writes the project, makes a first git commit, and offers to deploy.
When done, it prints the workspace URL and the import commands for your
migration source.

You'll work with three files:

| File             | What it's for                                                                 |
| ---------------- | ----------------------------------------------------------------------------- |
| `alchemy.run.ts` | Your workspace's settings. See [Configuration](configuration.md).             |
| `.env`           | API keys for outside services, uploaded as secrets on deploy. Git ignores it. |
| `package.json`   | The `deploy`, `plan`, `dev`, `destroy` and `logs` scripts.                    |

Always use these scripts, on every machine and in CI: they deploy the
`production` stage. A bare `alchemy deploy` creates a second, empty workspace on
the same domains.

If you skip the deploy, or it fails, the project stays. Fix the problem and run:

```sh
cd acme-workspace
bun run deploy
```

To use an API token instead of a browser login, set `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`.

## Sign in for the first time

Open `https://<hostname>`. Enter your name and a personal address on one of
your mail domains, and register a passkey. You become the administrator. Then
invite everyone else (see [Mail](mail.md)).

## Mail domains

Each deploy sets up mail for your domains in Cloudflare, including the MX, SPF,
DKIM and DMARC records.

If a domain still has another provider's MX records, the wizard lists them. You
can remove them yourself, let the wizard remove them, or deploy later.
Removing them stops delivery to the old provider. `--yes` and `--no-deploy`
leave them in place.

If you're bringing existing mail over, keep access to the old provider. See
[Migration](migration.md#cutover-steps).

Only addresses you create in the workspace receive mail. Mail to any other
address on your domains is rejected.

## After the first deploy

Both steps are optional:

- With the Cloudflare AI provider, add credits in the Cloudflare dashboard
  under **AI → AI Gateway → Credits Available → Manage**. AI features stop
  working when credits run out, including in local development. See
  [AI](configuration.md#ai).
- For Spamhaus blocklist checks on incoming mail, get a Data Query Service key
  from Spamhaus. Add it to `.env` as `SPAMHAUS_DQS_KEY` and deploy again.

Push notifications need no setup. People turn them on under **Settings →
Notifications**.

Profile photos and the logo are resized by Cloudflare Images. The free 5,000
resizes a month are plenty. Past them, the original image is shown until the
month ends.

## Update

Read the release's upgrade notes first. **Administration** shows them when an
update is available. Then, in the project, run:

```sh
bun run update
```

It installs the latest release and deploys it. Add `--no-deploy` to deploy
later yourself. If it fails, fix the cause and run it again.

A project created before 0.5.2 has no `update` script. Run
`bunx @open-workspace/create@latest update` once to add it.

## Keep the Alchemy state

Alchemy's state holds the workspace's signing keys. If you lose it, the next
deploy creates new keys. SAML apps then need the new certificate, and people
have to turn push notifications on again.

## Scripted runs

With `--yes`, or without a terminal, the wizard asks nothing. It uses the
defaults below and stops when a choice has no default.

```sh
bun create @open-workspace acme-workspace --yes \
  --account "Acme" --domains acme.com,acme.org --hostname workspace.acme.com --ai cloudflare
```

| Flag                   | Default                                                               |
| ---------------------- | --------------------------------------------------------------------- |
| `--account <id\|name>` | The only account; required when the login reaches several             |
| `--profile <name>`     | `$ALCHEMY_PROFILE`, else `default`                                    |
| `--domains <list>`     | The account's only zone; required when it has several                 |
| `--hostname <host>`    | `workspace.<primary domain>`                                          |
| `--ai <provider>`      | `cloudflare`; also `openai`, `anthropic` (key from the env) or `none` |
| `--no-deploy`          | Off: the project is deployed                                          |
| `--no-git`             | Off: a git repository is created                                      |
| `--yes`, `-y`          | Off: you're asked for anything without a default                      |

A scripted run needs an existing Alchemy login, or `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`. It won't deploy while a mail domain has another
provider's MX records.
