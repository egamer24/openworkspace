# Configuration

Your workspace's settings are in `alchemy.run.ts`, in your project folder.
Change it, then run `bun run deploy`. If a setting is invalid, the deploy stops
and lists what to fix.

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

| Prop          | What it sets                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hostname`    | Required. Where the app is served, such as `mail.example.com`. It must be in a zone of your Cloudflare account. Passkeys and single sign-on apps are tied to it.                                                                                                                                                                                                                                                                        |
| `domains`     | Required. Your mail domains, primary first. Every sign-in and mail address is on one of them. See [Mail domains](deploy.md#mail-domains).                                                                                                                                                                                                                                                                                               |
| `ai`          | AI providers and features. See [AI](#ai).                                                                                                                                                                                                                                                                                                                                                                                               |
| `backups`     | Daily backups. See [Backups](#backups).                                                                                                                                                                                                                                                                                                                                                                                                 |
| `signIn`      | `passkeys: "device-bound"` takes only new passkeys that stay on one device, such as a security key. `sessions: "device-bound"` keeps sessions only in browsers that bind them to the device (Chrome on Windows and macOS); unbound ones from before sign out, so administrators who open the workspace only elsewhere (Safari, Firefox, phones) are locked out too until the setting is turned off. Passkeys added before keep working. |
| `webfinger`   | `true` answers WebFinger on each of `domains`, for apps that find who signs someone in from their address, such as Tailscale. See [SSO](sso.md#apps-that-find-the-issuer-from-an-address).                                                                                                                                                                                                                                              |
| `modules`     | The apps in the workspace, such as `Email()`.                                                                                                                                                                                                                                                                                                                                                                                           |
| `apps`        | Single sign-on apps declared in code. See [Single sign-on](sso.md#declare-apps-in-code).                                                                                                                                                                                                                                                                                                                                                |
| `webhooks`    | Webhook endpoints declared in code. See [Webhooks](webhooks.md#declare-endpoints-in-code).                                                                                                                                                                                                                                                                                                                                              |
| `teams`       | Teams declared in code; you put people on them in the workspace. See [SSO](sso.md#declare-apps-in-code).                                                                                                                                                                                                                                                                                                                                |
| `pushContact` | A `mailto:` or `https:` contact shown to push notification services instead of the app's URL.                                                                                                                                                                                                                                                                                                                                           |
| `env`         | Extra Worker bindings or variables.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `mockAuth`    | Local development and tests only: a demo sign-in that works only on `localhost`.                                                                                                                                                                                                                                                                                                                                                        |
| `seed`, `dev` | Local development only: SQL files to load into the database, and the host and port for `alchemy dev`.                                                                                                                                                                                                                                                                                                                                   |

`Email()` takes these options:

- `retention`: days a conversation stays in Trash or Spam before it's deleted
  for good, as `{ trash, spam }`. Spam defaults to 30 days. Trash, or a folder
  set to `null`, keeps mail until someone empties it. Example:
  `Email({ retention: { trash: 30, spam: 14 } })`.
- `archive`: a locked copy of all mail, kept for `{ years }`. Off by default.
  See [Mail archive](#mail-archive).
- `mtaSts`: mail to your domains only over TLS. On by default. See
  [MTA-STS](#mta-sts).
- `dmarc`: reports on who sends mail as your domains, and their DMARC
  policy. On by default. See [DMARC](#dmarc).

### Removing a mail domain

If you remove a domain from `domains` while addresses still use it, it stops
receiving mail and no new addresses can be created on it. Administration shows
a notice.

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

With `backups`, the workspace saves a snapshot once a day to an R2 bucket
of its own. It includes:

- people, teams, addresses, single sign-on apps, webhooks and branding;
- all mail, with folders and read state, and each mailbox's settings (rules,
  auto-reply, signatures, drafts, AI instructions, blocked and trusted senders,
  notifications);
- other modules' data.

Backups leave out passkeys, sessions, tokens, client secrets, signing secrets,
and apps and webhooks declared in code.

The first snapshot of a large workspace takes a while. After that, each takes
minutes. One snapshot is kept for each of the last `keepDays` days and
`keepWeeks` weeks, and the latest is always kept.

**Administration → Backups** shows the latest snapshot and any problems, and
has **Run now**. Only administrators see it.

### Keep a copy outside Cloudflare

The backups are in the same Cloudflare account as the workspace. If you lose
the account, you lose both. Copy them elsewhere on a schedule. For example,
with [rclone](https://rclone.org), an R2 API token that can read the backup
bucket, and a second storage provider:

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

Files that would be deleted go to `deleted/<date>` instead, so an emptied
bucket can't empty your copy. `--max-delete` stops a run that would delete far
too much. On the other side, expire `deleted/` after about 30 days. Don't
expire anything else: old files are still part of today's snapshot.

### Restore

Copy the bucket to your computer (`rclone copy r2:<backup-bucket>/backups
./backups`), then restore a snapshot as an administrator:

```sh
bunx @open-workspace/create import backup backups/2026-03-10T041700.000Z \
  --workspace https://mail.acme.com
```

Restore only adds what's missing. It never removes or rolls back anything.

- People come back as invitations, since passkeys can't be restored. Send each
  their link from **Administration → People**.
- Restored webhooks are off and have a new secret. Restored confidential OIDC
  apps are disabled. The command lists them so you can rotate each secret and
  turn sign-in back on.
- Forward destinations may need confirming again. One that couldn't be added
  shows **Not added to Cloudflare** in the address editor. **Save address**
  retries it.
- A team is restored once all its members are.

Restore refuses unfinished snapshots and snapshots with errors. Use
`--partial` to restore what's there. If anything is skipped or fails, the
command exits with code 1. Fix the cause and run it again.

Cloudflare also keeps 30 days of the database's history
([D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)).

## Mail archive

Some businesses must keep their mail unchanged for years (in Germany, for
example, § 257 HGB, § 147 AO and the GoBD). Backups can be
deleted, and they miss mail deleted on the day it arrived. Use the mail archive:

```ts
modules: [Email({ archive: { years: 10 } })],
```

The deploy creates an R2 bucket, `MailArchive`, with a
[bucket lock](https://developers.cloudflare.com/r2/buckets/bucket-locks/). No
one can delete or change a message in it until it is `years` old, not even the
workspace or an API token.

- Every message the workspace accepts or sends is kept, including Spam,
  mailing lists, forwards and auto-replies. Files are stored as
  `<year>/<month>/incoming/<id>.eml` and `<year>/<month>/outgoing/<id>.eml`.
- Refused mail and drafts aren't archived. A draft is archived once it's sent.
  Neither are the reports read at `tls-reports@` and `dmarc-reports@`
  ([MTA-STS](#mta-sts), [DMARC](#dmarc)): they are data, not anyone's mail.
- Archiving never delays or bounces mail. A failed copy is retried for a week.
  **Administration → Mail archive**
  shows what's archived and what isn't yet, and has **Archive now**.
- Archiving starts with the deploy that turns it on. Earlier mail isn't
  archived.

Archived mail can't be erased early, not even for an erasure request. Set
`years` to the period you're legally required to keep mail. List the archive in
your records of processing.

### How sent mail is kept

Received mail is kept exactly as it arrived. Sent mail is rebuilt from what the
workspace handed to Cloudflare: text, HTML, attachments, sender, recipients,
headers, Message-ID and send time. Cloudflare's own headers and DKIM signature
aren't in it. Describe it that way in your GoBD procedure documentation
(Verfahrensdokumentation).

### The bucket lock

- It blocks deleting and overwriting from the workspace, the Cloudflare
  dashboard and the S3 API.
- Anyone who can edit the bucket's settings can change or remove the lock, and
  that unlocks existing copies. Changing `archive.years` and deploying does
  this too. Cloudflare's
  [audit log](https://developers.cloudflare.com/fundamentals/account/account-security/review-audit-logs/)
  records such changes. Keep the people who can make them few.
- Removing `archive` stops archiving new mail. The bucket and its lock stay.
- Lock mail only for the period the law requires. Under the GDPR, personal
  data must be deleted once it's no longer needed. German periods run from the end of the calendar year, but the
  lock counts from the day each message is saved. So add a year (`years: 11`
  for 10 years).
- When the lock ends, a message stays until someone deletes it.

## MTA-STS

Other mail servers deliver to your domains over TLS when they can, but someone
between them can strip it and read the mail. With MTA-STS, servers that honor
it, such as Gmail and Microsoft 365, deliver only over TLS and only to
Cloudflare's mail servers. It's on unless you turn it off:

```ts
modules: [Email({ mtaSts: false })],
```

- The deploy adds `_mta-sts.<domain>`, which names Cloudflare's policy for
  Email Routing, and serves that policy at `mta-sts.<domain>`.
- Senders send a daily report on how mail reached you over TLS and what
  failed to `tls-reports@<domain>` (`_smtp._tls.<domain>`).
  **Administration → Delivery reports** shows them. To get them elsewhere
  too, add `reports`: an address or `https:` URL, as in
  `Email({ mtaSts: { reports: "postmaster@example.com" } })`. A reporting
  record the domain already has keeps its addresses and gets the
  workspace's added.
- The policy is enforced, so every MX of the domain must be Email Routing's.
  `Email()` sets those up. Turn it off for a domain that also gets mail
  elsewhere, or that serves an MTA-STS policy of its own (an `_mta-sts` TXT
  record, or something already at `mta-sts.<domain>`): the deploy stops at
  those rather than replace them. Turning it off keeps `_mta-sts`, which may
  have been yours before; delete it if it wasn't.

## DMARC

DMARC tells receivers what to do with mail that claims to be from your domain
but isn't signed by it, and to report what they saw. The deploy adds
`dmarc-reports@<domain>` to each domain's `_dmarc` record, and creates one
if there is none:

- Receivers such as Gmail and Microsoft 365 send a daily report there.
  **Administration → Delivery reports** lists who sent mail as each domain
  and how much of it failed. A failing sender is a service you haven't set
  up for your domain, or someone sending as you.
- A record the domain has keeps its policy and its other report addresses. A
  new one says `p=none`: report only. A subdomain without a record of its own
  gets none unless you set `policy`, since it has its parent's.
- To set the policy, add it: `none` (only report), `quarantine` (to spam) or
  `reject`. Start with `none` if other services send mail as your domain,
  and check the reports first:

  ```ts
  modules: [Email({ dmarc: { policy: "reject" } })],
  ```

- To get the reports elsewhere too, add `reports`: an address. One on
  another domain gets them only once that domain allows it with a TXT
  record `<your domain>._report._dmarc.<its domain>` of `v=DMARC1`, as
  DMARC services set up for you. To leave the
  record alone, `dmarc: false`. Taking the workspace out of it later removes
  only its address; the policy stays.
- A `_dmarc` that is a CNAME to a DMARC service is left alone: add
  `dmarc-reports@<domain>` there if you want the reports in the workspace.
- Reports come from anyone who can pass DMARC for their own domain, so the
  screen names each sender's verified domain, not the name a report gives
  itself. Reports about domains that aren't yours are dropped, and so are a
  sender's past 20 a day for each of your domains, and reports of a
  period that hasn't ended yet.

## AI

AI is optional. Under `ai.providers`, list where models run, under names you
choose. Under `ai.features`, turn features on and point each at a provider.

| `type`                          | Settings                                                                                                     | Model ids                                                                                                                  |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `cloudflare`                    | `gateway` (optional; the account's default AI Gateway otherwise). No key: billed to your Cloudflare account. | Workers AI (`@cf/zai-org/glm-4.7-flash`), AI Gateway models (`openai/…`, `anthropic/…`, `google/…`), or `dynamic/…` routes |
| `openai`, `anthropic`, `google` | `apiKeyEnv` (required), `baseURL` and `headers` (optional)                                                   | The vendor's own ids (`gpt-5.5`, `claude-haiku-5-5`)                                                                       |
| `openai-compatible`             | `baseURL` (required), `apiKeyEnv` and `headers` (optional). For OpenRouter, vLLM, Ollama and similar.        | Whatever the endpoint accepts                                                                                              |

A feature you leave out, or set to `enabled: false`, is off. If no installed
module offers a feature, the deploy fails. Mail offers these:

| Feature          | What it does                                          |
| ---------------- | ----------------------------------------------------- |
| `classification` | Catches spam and sorts incoming mail into folders     |
| `translation`    | Translates messages and attachments when someone asks |

Each enabled feature sets `provider` (a name from `ai.providers`), `model`, and
optionally `reasoning`: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`,
`max`, or `provider-default`.

Never put API keys in `alchemy.run.ts`. `apiKeyEnv` names a variable. Put the
key in `.env` under that name, for example `ANTHROPIC_API_KEY=…`. The deploy
fails if the key is missing.

The model sees the full text of incoming mail. Check the provider's
data-retention terms first. See [AI sorting](mail.md#ai-sorting).

## Secrets

Secrets go in `.env` (or the environment) and are uploaded when you deploy.

| Name                                 | When you need it                                  |
| ------------------------------------ | ------------------------------------------------- |
| Each provider's `apiKeyEnv`          | Whenever that provider is declared                |
| `SPAMHAUS_DQS_KEY`                   | Optional. Turns on Spamhaus blocklist checks      |
| SCIM tokens of apps declared in code | Whatever names you read with `Config.Redacted(…)` |

The first deploy creates signing keys, push keys and storage credentials.
