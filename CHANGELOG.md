# Changelog

What changed in each OpenWorkspace release, for the people who run a
workspace. Every package (`@open-workspace/core`, `@open-workspace/email`,
`@open-workspace/create`) shares one version. To update, see
[Deploy → Update](https://openworkspace.dev/docs/deploy#update).

## 0.7.5 — 2026-12-06

### Changed

- New projects using OpenAI directly get `gpt-6-luna` for AI sorting and
  translation, as with Cloudflare.

### Fixed

- AI sorting tells business proposals from promotion better.

## 0.7.4 — 2026-12-06

### Added

- Mail apps that ask for the IETF's mail scope
  (`urn:ietf:params:oauth:scope:mail`) get mail access, and a mail app that
  names no resource can use JMAP. Allodia Mail & Calendar and Sterna Mail now
  sign in. [MCP and JMAP](https://openworkspace.dev/docs/mcp-and-jmap#apps-that-work)
  lists the apps that work.
- Web mail apps on other sites can call JMAP: it answers CORS for any origin,
  since it takes only bearer tokens.

## 0.7.2 — 2026-12-06

### Added

- Sessions are bound to the device in browsers that support Device Bound
  Session Credentials (Chrome on Windows and macOS): a stolen session
  cookie no longer signs in elsewhere. Sessions from before are bound the next
  time the app opens in such a browser. Other browsers sign in as before.
- `signIn: { sessions: "device-bound" }` keeps sessions only in browsers
  that bind them to the device; elsewhere, sign-in explains why it can't
  keep you signed in. Sessions from before that no browser bound sign out.
- `signIn: { passkeys: "device-bound" }` in alchemy.run.ts takes only new
  passkeys that stay on one device, such as a security key, and refuses
  synced ones (iCloud Keychain, Google Password Manager, password managers).
  Passkeys added before keep working.
- `webfinger: true` answers WebFinger on the workspace's domains with the
  workspace as the OIDC issuer, so apps that find it from an address, such
  as Tailscale, can use it for sign-in.
- MTA-STS is on: Gmail, Microsoft 365 and other senders that honor it
  deliver to your domains only over TLS. `Email({ mtaSts: false })` turns it
  off, for a domain that also gets mail elsewhere or serves its own MTA-STS
  policy: set it before upgrading such a domain, or the deploy stops at its
  `_mta-sts` or `mta-sts` record.
- The deploy adds the workspace's report address to each domain's DMARC
  record, keeping its policy, or creates one that only reports.
  `Email({ dmarc: { policy } })` sets the policy; `dmarc: false` leaves the
  record alone.
- **Administration → Delivery reports** shows the daily reports senders and
  receivers mail to `tls-reports@` and `dmarc-reports@` on your domains:
  mail delivered to you over TLS, and who sent mail as you and whether it
  passed DMARC.
- Mail apps that ask only for an address find JMAP at
  `https://<mail domain>/.well-known/jmap`.

### Upgrade notes

- The deploy now adds Worker routes on each mail domain
  (`/.well-known/jmap`, and `/.well-known/webfinger` with `webfinger`) and
  the custom domain `mta-sts.<domain>`. Deploying with `alchemy login`
  needs nothing more; an API token needs **Workers Routes: Edit** on those
  zones. The routes answer only where the domain is proxied by Cloudflare.
- A domain that already has an MTA-STS policy of its own needs
  `Email({ mtaSts: false })` before this deploy (see Added).

## 0.7.1 — 2026-12-05

### Fixed

- SCIM provisioning works: every sync failed on its first request with
  "Illegal invocation".
- Senders' BIMI logos download again; each failed with "The logo could not be
  downloaded".
- The consent screen asks to "See your teams that can use this app".

### Changed

- The deploy applies SSO apps and webhooks declared in alchemy.run.ts once
  the Worker is live, instead of the Worker on a later request. A team an
  app names that doesn't exist fails the deploy and names it.
- Teams can be declared in alchemy.run.ts with `Team`: their name, handle
  and description, read-only in the admin UI. People are put on them in the
  workspace. A team with the handle that exists is taken over.

## 0.7.0 — 2026-12-04

### Changed

- A team member's "send" switch is a team permission now, so other modules
  can add their own per-member switches.
- A person's address is their sign-in, kept with them; making another of
  their mailboxes primary changes what they sign in with.
- The administration tools for addresses moved to the mail module, with
  `list_addresses` to see them all; `get_administration` no longer lists
  mailboxes.
- The MCP tool `get_administration` also answers with the scopes the app was
  granted, so an agent no longer takes administrator-only scopes for missing.
- AI features belong to the modules that offer them; `ai.features` naming
  one no installed module offers fails the deploy instead of doing nothing.
  The Worker binds Workers AI only with a `cloudflare` provider.

### Upgrade notes

- `mailDomains` in alchemy.run.ts is now `domains`, and `--mail-domains` is
  `--domains`: they are the workspace's domains, which everyone signs in
  with. Rename it before you deploy this version.
- Core no longer knows about mailboxes: addresses, delivery and who may
  send from a team's addresses belong to the mail module. For module
  authors, the `mailboxSaved`, `mailboxDeleted` and `mailboxAccessChanged`
  hooks, `createMailboxAddress` and the `teamAddress`/`userAddress` sections
  are gone; there are new hooks for people and teams (`personCreating`,
  `personCreated`, `personRenamed`, `teamsChanged`), team permissions, and
  resources that events are about (see Modules).
- Backups made before this version can't be restored by it.
- Mail webhook deliveries still queued or retrying when you deploy this
  version are marked failed; later events are delivered as usual.
- API renames, for scripts and agents that call the admin API: a webhook's
  `mailboxIds` is `resourceIds` (and its list's `mailboxes` is `resources`);
  a team member's `canSend` is `permissions` (`["send_mail"]`); in
  `/api/admin/state`, `mailDomains` is `domains`, a person's
  `personalEmail` is `email`, and `mailboxes` and `unlistedMailDomains` are
  gone (addresses are at `/api/admin/mailboxes`).

## 0.6.6 — 2026-12-03

### Changed

- MCP clients are pointed at every workspace scope, not only mail, so
  ChatGPT and others can also see people and, once an administrator ticks
  them on the consent screen, use the administration tools.
- The consent screen starts with each area folded to one line, so a request
  for many scopes still fits on one screen.
- The app switcher lists Calendar and Drive as coming soon, beside Git.

## 0.6.5 — 2026-12-03

### Changed

- An app that asks for scopes it may not have gets the rest instead of an
  error: an SSO app those its administrator didn't tick, an AI app `groups`
  or scopes the workspace doesn't know.
- ID tokens and userinfo also carry `given_name` and `family_name` (with
  `profile`) and `preferred_username`, the email address (with `profile` and
  `email`).

### Fixed

- ChatGPT can connect to the MCP server: apps whose metadata document signs
  token requests with a key (`private_key_jwt`) are accepted, and AI apps may
  ask for `openid`, `profile` and `email`, which ChatGPT and Gemini CLI do.
- Cursor can register itself: an app may come back at its own scheme
  (`cursor://…`), and a registration's unknown scopes, grant types and
  authentication method are replaced instead of refused.
- MCP Inspector and other browser-based clients can read the server's
  metadata, register and get tokens.
- A refresh repeated within 30 seconds, by a retry or a second process with
  the same refresh token, no longer signs the app out: each gets a pair of
  its own.
- Apps that send `prompt=select_account` can sign in.
- The MCP server answers at `/mcp/` as at `/mcp`.
- A refused sign-in from an AI app no longer makes the browser ask for a user
  name and password.

## 0.6.4 — 2026-12-02

### Added

- AI agents can subscribe to workspace events over MCP (the Events
  extension): new mail, mail sent, and changes to people and addresses. They
  poll, keep a stream open, or register a webhook, and resume from where they
  left off for up to a week. See
  [MCP and JMAP → Events](https://openworkspace.dev/docs/mcp-and-jmap#events).
- MCP tools describe what they answer with (`outputSchema`), so agents know
  the shape of a result before calling.

### Changed

- Creating a public OIDC application through the admin API answers
  `clientSecret: null` instead of leaving the field out.

### Fixed

- On iOS, pulling down Settings or Administration no longer drags the whole
  screen and its header away from the top.

## 0.6.3 — 2026-12-02

### Changed

- The consent screen is a compact list of checkboxes, by area: you choose
  which permissions an app gets, and it gets only those. Administration
  starts unchecked. Asked again, the screen starts from your earlier answers
  and marks what the app never asked for before as **New**; an app asking
  only for what you already answered goes straight back.
- Unchecking a permission an app already had ends its tokens, so it signs in
  again with less. Allowing more keeps them.
- **Allow** needs at least one permission besides signing in and staying
  connected, when the app asks for one.

### Fixed

- On iOS, the status bar of the installed app takes the header's colour in
  Settings and Administration.
- AI sorting no longer shows a high spam likelihood on mail it judged
  legitimate.

## 0.6.2 — 2026-12-02

### Fixed

- A device whose browser replaced its push subscription subscribes again on
  its own and keeps getting notifications. A browser that only lets a click
  subscribe gets an offer to turn them on again when the app starts.
- `bun run update` run again after a failed install or deploy installs and
  deploys, instead of saying the project is already on the release.
- The installed app on iOS 26 and later no longer has a frosted blur over
  its top bar.
- Claude Code can sign in to the MCP server: an app's `http://localhost`
  redirect, like `http://127.0.0.1`'s, may come back on any port.

## 0.6.1 — 2026-12-02

### Fixed

- Deploying with mail failed with "Module email binds EMAIL_ROUTING_ACCOUNT_ID,
  which module email binds".

## 0.6.0 — 2026-12-02

### Added

- An administrator can delete a disabled person under **Administration →
  People**, with their addresses and what each app keeps for them. Webhooks
  get `user.deleted`.
- Modules can handle workspace events with `on` on `WorkspaceModule`, e.g.
  `"email.received"`: run from a queue after the change, with retries (see
  [Modules → Events](https://openworkspace.dev/docs/modules#events)).
- `@open-workspace/email/module` lets other modules send mail from a mailbox
  on a person's behalf (`sendMail`) and read received messages (see
  [Modules → Sending mail](https://openworkspace.dev/docs/modules#sending-mail)).
- Modules can have cron schedules of their own (`crons` on
  `WorkspaceModuleInfra`), and a `personErased` hook.
- Modules can send push notifications with `sendPush` (see
  [Modules → Push notifications](https://openworkspace.dev/docs/modules#push-notifications)).
- Modules can serve an OAuth protected resource of their own, as mail does
  JMAP: `protectedResources` on `WorkspaceModule`, checked with
  `resourceAccessToken` and `resourceChallenge` (see
  [Modules → Protected resources](https://openworkspace.dev/docs/modules#protected-resources)).
- Modules can add sections to a person's and a team's card under
  Administration (`person`, `team` on `ClientModule`), blocks to **Settings →
  Notifications** (`notifications`), and a sentence to what **Delete person**
  says is deleted (`personErasure`). A module's route about a person takes
  `guardUserTarget`, as core's do.
- Modules can extend each other's screens through typed slots
  (`ClientExtensions`, `extensions` on `ClientModule`). Mail offers actions on
  a message and on an attachment, cards above a message for parts such as a
  `text/calendar` invitation, and places to attach files from in the composer
  (see [Modules → Mail's slots](https://openworkspace.dev/docs/modules#mails-slots)).
- Mail's slots also take recipient suggestions, panels beside an open
  conversation, and composer entries that insert text or a link at the cursor.
- The installed app is in the system's share sheet: what is shared opens
  **/share**, where a module's share target takes it (`shareTargets` on
  `ClientModule`). Mail's **New message** opens the composer with the text and
  files (see [Modules → Share targets](https://openworkspace.dev/docs/modules#share-targets)).

### Changed

- Push notifications belong to the workspace, not to mail: a device is turned
  on under **Settings → Notifications**, and every app's notifications reach
  it. Which mailboxes notify you is on the same page, no longer under
  **Settings → Mail → Notifications**.
- A JMAP token carries only mail scopes: others an app asks for with it are
  dropped before consent.
- `import backup` streams each object from disk, and takes objects as large
  as the workspace's Cloudflare plan lets a request be (100 MB on Free and
  Pro), instead of 25 MiB.
- Module backups stream objects, so a module can back up files larger than a
  Worker's memory.
- Every module's hook runs even when another module's fails.
- The Worker refuses to start, or the deploy fails, when two modules handle
  incoming mail or use the same queue role or binding, when a module handles
  an event no module sends, or when a module's server has another name than
  its `WorkspaceModuleInfra`.

### Fixed

- Uploading an attachment whose content type has parameters, such as
  `text/calendar; method=REQUEST`, no longer fails.
- Updating a workspace no longer fails when core or a module brings a new
  migration, or when a module is added: each module's D1 migrations are
  their own history, in `__alchemy_migrations_<module>`.

### Upgrade notes

- A workspace deployed before this release needs one manual step, right
  before its first deploy of this release:
  1. Update the project without deploying:
     `bunx @open-workspace/create@latest update --no-deploy`.
  2. Find the workspace's D1 database name: `bunx wrangler d1 list`, or
     **D1** in the Cloudflare dashboard.
  3. Move mail's migration history to its own table:

     ```sh
     bunx wrangler d1 execute <database> --remote --command "
     CREATE TABLE \"__alchemy_migrations_email\" (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric, name text, applied_at TEXT);
     INSERT INTO \"__alchemy_migrations_email\" (hash, created_at, name, applied_at)
       SELECT hash, created_at, substr(name, length('modules/email/') + 1), applied_at
       FROM __alchemy_migrations WHERE name GLOB 'modules/email/*' ORDER BY id;
     DELETE FROM __alchemy_migrations WHERE name GLOB 'modules/email/*';"
     ```

     Run it again for every other module with migrations, with `email`
     replaced by the module's name.

  4. Deploy: `bun run deploy`.

  Skipping step 3 stops the deploy with `RewrittenMigrationHistoryError`,
  naming the `modules/email/…` migrations; nothing is changed, so run it and
  deploy again. After step 3, don't deploy an older release: it would try
  to run mail's migrations again. For local development, delete `.alchemy`
  to start over with the demo data.

- `seed` files run again on every deploy that changes a migration (and on
  the first deploy of this release), so their statements must be safe to
  repeat, e.g. `INSERT OR IGNORE`.

- Move `pushContact`, if you set it, from `Email({ … })` to
  `OpenWorkspace({ … })`.
- A device gets notifications again once the app is opened on it after the
  update; nobody has to turn them on again. Mailbox choices are kept.
- Modules:
  - The `sessionsEnded` hook is gone; core drops a device's notifications
    with its session.
  - A backup's `putObject` takes `{ body, size, sha256 }` (a stream or bytes;
    `backupObject(bytes)` hashes bytes) and resolves to the object's name.
    `restore` gets `object` as a stream `{ body, size, sha256 }`, and
    `restoreScopes` sees only the line (see
    [Modules → Backups](https://openworkspace.dev/docs/modules#backups)).
  - `authenticateAccessToken`, `jmapResourceUri` and
    `jmapProtectedResourceMetadataUrl` are removed; use `resourceAccessToken`
    and `resourceChallenge`.

## 0.5.2 — 2026-11-30

### Added

- `bun run update` in a workspace's project moves it to the latest release,
  with the Alchemy and Effect versions that release needs, and deploys it.
  Administration's update notice points to it. A project created before this
  release gets the script by running `bunx @open-workspace/create@latest
  update` once.

### Changed

- Administration shows a new release within an hour of it coming out,
  instead of up to six hours.
- Alchemy 2.0.0-beta.87 and Effect 4.1.7.

### Upgrade notes

- A project needs the new Alchemy and Effect versions with this release.
  `bunx @open-workspace/create@latest update` sets them, installs and
  deploys.

## 0.5.1 — 2026-11-30

### Fixed

- Turning on someone whose invitation was revoked gives them back an
  invitation, instead of an active account they can't sign in to.
- A message Email Sending refused no longer shows a week later as a lost copy
  under **Mail archive**.
- Undoing a spam report no longer reverts a teammate's change made meanwhile.
- A team's footer sits below its addresses.
- An app registered by anyone no longer sends its sign-in errors back to
  itself for people who never approved it.
- The consent screen shows an app's whole host name instead of cutting off
  its end.
- An app needs `mail.send` as well as `mail.organize` to set an auto-reply or
  a signature.
- Only someone who can open a mail webhook's mailboxes can rotate its signing
  secret.
- Auto-replies go only to an envelope sender that SPF or a verified From
  proves, so a stranger can't aim them at someone else.
- A trusted sender's warnings are hidden only for mail proven to be from
  them. Unverified mail claiming the workspace's own domain shows a danger
  warning.
- DMARC counts only when it passed for the From address shown, and imported
  mail no longer keeps authentication results from its own headers.
- An administrator's app token needs `admin.access` to rename, disable or
  sign out another administrator.
- SAML: longer RelayState values (up to 2 KB) are accepted, and a signed
  request from an app without a certificate is treated as unsigned when
  signing isn't required.
- OIDC: native apps' loopback redirects may use any port (RFC 8252), and
  `/userinfo` accepts a lowercase `bearer`.
- A webhook can be renamed or turned off after one of its mailboxes is
  deleted.
- A reply-all to a list post, arriving directly, stays in the list's thread.
- JMAP: a method that fails answers `serverFail` instead of failing the whole
  request, so a client doesn't send a message twice.
- `import idp` takes `--include-suspended` and `--groups`; Okta users who are
  locked out or whose password expired are imported.
- `import mbox` uses the Date header for messages whose From line has no
  time zone (Thunderbird).

### Upgrade notes

- An app (MCP or OAuth) that sets auto-replies or signatures now needs
  `mail.send` as well as `mail.organize`; connect it again to grant it.

## 0.5.0 — 2026-11-28

### Added

- The setup wizard suggests `workspace.<domain>`, offers to remove conflicting
  MX records after confirmation, and prints migration commands after deployment.
- Directory migration from Microsoft Entra ID, Okta, Keycloak and CSV. Supported
  OIDC and SAML applications can be imported disabled for review, including
  SAML applications from service provider metadata.
- Mailbox rules, out-of-office auto-replies, per-mailbox signatures, and
  server-side drafts that JMAP apps share.
- Aliases, forwards, catch-all and plus addressing for mailboxes and teams.
- Daily backups of the workspace and each app's data, to a bucket of their
  own, and restoring them. Turn them on with `backups` in `alchemy.run.ts`
  (see [Backups](https://openworkspace.dev/docs/configuration#backups)).
- An optional write-once archive of all mail (see
  [Mail archive](https://openworkspace.dev/docs/configuration#mail-archive)).
- Trash and Spam can be emptied, and empty themselves automatically.
- JMAP: drafts and forwards shared with the web app, Email/import,
  Email/queryChanges, and incremental Foo/changes.
- Search covers sender and recipient addresses, and finds quoted text
  separately from what the sender wrote.
- Administration shows when a new version is out, with what changed since the
  version you run.

### Changed

- New mail folders appear after Inbox. Mail actions take effect immediately and
  can be undone.
- Administration opens on Branding for workspace administrators.

### Fixed

- Restored mail rejoins its conversation and isn't duplicated.
- Sent mail shows as read in JMAP apps; long bodies and delivery statuses are
  kept.
- A disabled person's forwards stop sending their mail on.
- Changing a team's members checks each person who changes.

### Upgrade notes

- Modules: `deferWebhookTask` takes only the task; background work uses
  `waitUntil` from `cloudflare:workers`. The `sessionRevoked(db, { userId,
  sessionId })` hook is now `sessionsEnded(db, userId)`, called whenever a
  person's sessions end (signed out, revoked, replaced or pushed out).
  `ClientModule.prefetch` no longer gets `search`. Core's tables (`users`,
  `teams`, `mailboxes`…) are imported from `@open-workspace/core/schema`
  instead of `/module`, and a module's `tsconfig.json` needs
  `"ESNext.TypedArrays"` in `lib`. New helpers: `inJsonList(column, ids)`
  filters by a long id list in one query, and `insertRowSlices` inserts many
  rows within D1's bound-value limit.
- Automatic deletion counts from when a conversation entered Trash or Spam,
  so conversations already there before the update stay until the folder is
  emptied.
- Each mailbox rebuilds its search index the first time it opens after the
  update; a very large mailbox may take a few seconds longer to open once.

## 0.4.2 — 2026-11-13

### Fixed

- One broken incoming message can no longer stall a mailbox.
- Spam replies no longer move the conversation they answer; Not spam puts a
  reply back in its conversation and opens it.
- AI sorting files only new conversations into folders.
- Signing a session out ends its push notifications.
- Attachment uploads are held to the size they declared, and images that
  can't be proxied are left out of mail.
