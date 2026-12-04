# Configuration

You configure the workspace in `alchemy.run.ts`, in your project folder. Change
it, then run `bun run deploy`. If a setting is invalid, the deploy stops and
lists what to fix.

```ts
// alchemy.run.ts
import * as Cloudflare from "@alchemy.run/cloudflare";
import { OpenWorkspace, providers } from "@open-workspace/core/alchemy";
import { Email } from "@open-workspace/email/alchemy";
import * as Alchemy from "alchemy";

export default Alchemy.Stack(
  "Workspace",
  { providers: providers(), state: Cloudflare.state() },
  OpenWorkspace({
    hostname: "mail.example.com",
    domains: ["example.com", "example.org"],
    ai: {
      providers: {
        cloudflare: { type: "cloudflare" },
        anthropic: { type: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY" },
      },
      features: {
        classification: {
          enabled: true,
          provider: "cloudflare",
          model: "openai/gpt-6-luna",
          reasoning: "medium",
        },
        translation: {
          enabled: true,
          provider: "anthropic",
          model: "claude-haiku-5-5",
          reasoning: "none",
        },
      },
    },
    modules: [Email()],
  })
);
```

## Props

| Prop          | What it sets                                                                                                                                                            |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hostname`    | Required. Where the app is served, such as `mail.example.com`. It must be in a zone of your Cloudflare account. Passkeys and single sign-on apps are tied to it.        |
| `domains`     | Required. Your domains, primary first. Everyone signs in with an address on one, and every mail address must be on one too. See [Mail domains](deploy.md#mail-domains). |
| `ai`          | AI providers and the features that use them. See [AI](#ai).                                                                                                             |
| `backups`     | Daily snapshots of the workspace to a bucket of their own. See [Backups](#backups).                                                                                     |
| `modules`     | The apps in the workspace, such as `Email()`.                                                                                                                           |
| `apps`        | Single sign-on apps declared in code. See [Single sign-on](sso.md#declare-apps-in-code).                                                                                |
| `webhooks`    | Webhook endpoints declared in code. See [Webhooks](webhooks.md#declare-endpoints-in-code).                                                                              |
| `pushContact` | The `mailto:` or `https:` contact push services see for the workspace's notifications, instead of the app's URL.                                                        |
| `env`         | Extra Worker bindings or variables.                                                                                                                                     |
| `mockAuth`    | Local development and tests only: a demo sign-in that works only on `localhost`.                                                                                        |
| `seed`, `dev` | Local development only: SQL files to load into the database, and the host and port for `alchemy dev`.                                                                   |

`Email()` takes two options:

- `retention`: how many days a conversation stays in Trash or Spam before it is
  deleted permanently, as `{ trash, spam }`. Spam defaults to 30 days. Trash,
  or a folder set to `null`, keeps mail until someone empties it. For example,
  `Email({ retention: { trash: 30, spam: 14 } })`.
- `archive`: a write-once copy of every message the workspace receives and
  sends, locked for `{ years }` in a bucket of its own. Off by default. See
  [Mail archive](#mail-archive).

### Removing a mail domain

If you take a domain out of `domains` while addresses still use it, the
domain stops receiving mail and no new addresses can be created on it.
Administration shows a notice.

To retire a domain cleanly:

1. Give each person and team on it an address on another domain. Make it the
   person's primary address.
2. Delete the old addresses.
3. Remove the domain from `domains` and deploy.

## Backups

```ts
OpenWorkspace({
  // …
  backups: { keepDays: 14, keepWeeks: 8 }, // or {} for these defaults
});
```

With `backups`, the deploy creates an R2 bucket for them alone. Once a day the
workspace takes a snapshot of:

- people, teams, addresses, single sign-on apps, webhooks and branding;
- every mailbox's mail, with its folders, read state and conversations, and
  its settings: rules, auto-reply, signatures, drafts, AI instructions, blocked
  and trusted senders, and notification choices;
- other modules' data.

Passkeys, sessions, tokens, client secrets and signing secrets aren't backed
up, nor apps and webhooks declared in code.

Each snapshot stores only what's new, so after the first one (which takes a
while for a large workspace) a snapshot takes minutes. The newest good
snapshot of each of the last `keepDays` days and `keepWeeks` weeks is kept,
and the latest one always.

**Administration → Backups** shows the latest snapshot, any problems, and
**Run now**. Only administrators see it.

### Keep a copy outside Cloudflare

The backup bucket is in the same Cloudflare account as the workspace: losing
or compromising the account takes both. Copy it elsewhere on a schedule. With
[rclone](https://rclone.org), an R2 API token with read access to the backup
bucket, and a remote for the other side:

```ini
# ~/.config/rclone/rclone.conf
[r2]
type = s3
provider = Cloudflare
access_key_id = …
secret_access_key = …
endpoint = https://<account-id>.r2.cloudflarestorage.com

[offsite]
type = b2
account = …
key = …
```

```sh
# crontab: every night at 03:30, after the day's snapshot
30 3 * * * rclone sync r2:<backup-bucket>/backups offsite:acme-workspace-backups/backups \
  --backup-dir offsite:acme-workspace-backups/deleted/$(date +\%F) \
  --max-delete 5000 --fast-list
```

Whatever `sync` would delete goes to `deleted/<date>` instead, so an emptied
bucket can't empty the copy, and `--max-delete` stops a run that would delete
far more than retention does. Have the other side expire `deleted/` after, say,
30 days, so deleted mail eventually leaves the backups too. Don't expire
anything else: old objects are still part of today's snapshot.

### Restore

Copy the bucket to your computer (`rclone copy r2:<backup-bucket>/backups
./backups`), then restore a snapshot as an administrator:

```sh
bunx @open-workspace/create import backup backups/2026-03-10T041700.000Z \
  --workspace https://mail.acme.com
```

Restore adds what the workspace is missing and leaves what exists alone. It
never removes or rolls back mail.

- People come back as invitations, since passkeys can't be restored. Send
  each their link from **Administration → People**.
- Restored webhooks are off, with a new secret. Restored confidential OIDC
  apps are disabled; the command lists them so you can rotate each secret and
  enable sign-in.
- Forward destinations may need confirming again in Cloudflare. One that
  couldn't be added shows **Not added to Cloudflare** in the address editor;
  **Save address** retries it.
- A team is restored once all its members are.

By default restore refuses unfinished snapshots and snapshots with errors, and
checks the files against the snapshot first. `--partial` restores what's
there. If anything is skipped or fails, the command exits with code 1; fix the
cause and run it again to finish.

Cloudflare also keeps 30 days of the database's history
([D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)).

## Mail archive

Some businesses must keep their mail unaltered for years (in Germany, for
example, § 257 HGB, § 147 AO and the GoBD). Backups don't do that: they can be
deleted, and they miss mail deleted the day it arrived. The mail archive does:

```ts
modules: [Email({ archive: { years: 10 } })],
```

The deploy creates an R2 bucket, `MailArchive`, with a
[bucket lock](https://developers.cloudflare.com/r2/buckets/bucket-locks/): no
one can delete or overwrite a message in it until it is `years` old, the
workspace and API tokens included.

- Every message the workspace accepts or sends is copied, including Spam,
  mailing list posts, forwarded mail and auto-replies. Received mail is kept
  byte for byte, as `<year>/<month>/incoming/<id>.eml`; sent mail as
  `<year>/<month>/outgoing/<id>.eml`.
- Refused mail and drafts aren't archived. A draft is archived once it's sent.
- Archiving never delays or bounces mail. A failed copy is retried for a week.
  **Administration → Mail archive** shows the counts, what isn't archived yet,
  and **Archive now**.
- Only mail from the deploy that turns the archive on is archived.

Archived mail can't be erased early, not even for an erasure request. Set
`years` to the period you're legally obliged to keep mail, and list the
archive in your records of processing.

### How sent mail is kept

Cloudflare Email Sending doesn't hand back the exact bytes it sends. The
archived copy of a sent message is MIME rebuilt from what the workspace gave
Email Sending: text, HTML, attachments, sender, recipients, headers, the
Message-ID and the time it was sent. Cloudflare's own headers and DKIM
signature aren't in it. Describe it that way in your GoBD procedure
documentation (Verfahrensdokumentation).

### What the lock does and doesn't guarantee

- It stops deletion and overwriting through the workspace, the dashboard and
  the S3 API alike.
- Anyone who can edit the bucket's settings can change or remove the lock,
  including by changing `archive.years` and deploying, and that unlocks
  existing copies. Cloudflare's
  [audit log](https://developers.cloudflare.com/fundamentals/account/account-security/review-audit-logs/)
  records such changes: keep the people who can make them few.
- Removing `archive` stops archiving new mail but keeps the bucket and its
  lock.
- Pick the period the law requires, not "forever": the GDPR wants personal
  data deleted once it's no longer needed. German periods run from the end of
  the calendar year, while the lock counts from the day each copy is written,
  so lock for a year more (`years: 11` for 10 years).
- When its lock ends, a copy stays until someone deletes it.

## AI

AI is optional. Under `ai.providers` you name where models run, using any names
you like. Under `ai.features` you turn features on and point each at a
provider.

| `type`                          | Settings                                                                                                     | Model ids                                                                                                                  |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `cloudflare`                    | `gateway` (optional; the account's default AI Gateway otherwise). No key: billed to your Cloudflare account. | Workers AI (`@cf/zai-org/glm-4.7-flash`), AI Gateway models (`openai/…`, `anthropic/…`, `google/…`), or `dynamic/…` routes |
| `openai`, `anthropic`, `google` | `apiKeyEnv` (required), `baseURL` and `headers` (optional)                                                   | The vendor's own ids (`gpt-5.5`, `claude-haiku-5-5`)                                                                       |
| `openai-compatible`             | `baseURL` (required), `apiKeyEnv` and `headers` (optional). For OpenRouter, vLLM, Ollama and similar.        | Whatever the endpoint accepts                                                                                              |

The features are the modules'; a name no installed module offers fails the
deploy. A feature you leave out, or set to `enabled: false`, is off. Mail
offers these:

| Feature          | What it does                                          |
| ---------------- | ----------------------------------------------------- |
| `classification` | Catches spam and sorts incoming mail into folders     |
| `translation`    | Translates messages and attachments when someone asks |

Each enabled feature sets `provider` (a name from `ai.providers`), `model`, and
optionally `reasoning`: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`,
`max`, or `provider-default`.

API keys never go in `alchemy.run.ts`. `apiKeyEnv` names a variable, and you
put the key in `.env` under that name, for example `ANTHROPIC_API_KEY=…`. The
deploy fails if the key is missing.

The model sees the full text of incoming mail, so check the provider's
data-retention terms first. See [AI sorting](mail.md#ai-sorting).

## Secrets

Secrets go in `.env` (or the environment) and are uploaded when you deploy.

| Name                                 | When you need it                                  |
| ------------------------------------ | ------------------------------------------------- |
| Each provider's `apiKeyEnv`          | Whenever that provider is declared                |
| `SPAMHAUS_DQS_KEY`                   | Optional. Turns on Spamhaus blocklist checks      |
| SCIM tokens of apps declared in code | Whatever names you read with `Config.Redacted(…)` |

Signing keys, push keys and storage credentials are created by the first
deploy.
