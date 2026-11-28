# Changelog

What changed in each OpenWorkspace release, for the people who run a
workspace. Every package (`@open-workspace/core`, `@open-workspace/email`,
`@open-workspace/create`) shares one version. To update, see
[Deploy → Update](https://openworkspace.dev/docs/deploy#update).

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
