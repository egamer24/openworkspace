# Migrate to OpenWorkspace

After deployment, the setup wizard asks where you're migrating from and prints
the commands to run. Run each one with `--dry-run` first to see what it would
do, then without it to import.

## Choose a source

| From                     | Import                                  | Page                                     |
| ------------------------ | --------------------------------------- | ---------------------------------------- |
| Google Workspace         | People, teams, SAML apps, mail          | [Google Workspace](migration-google.md)  |
| Microsoft 365 / Entra ID | People, teams, OIDC and SAML apps, mail | [Microsoft 365](migration-microsoft.md)  |
| Okta                     | People, teams, OIDC and SAML apps       | [Okta](migration-okta.md)                |
| Keycloak                 | People, teams, OIDC and SAML clients    | [Keycloak](migration-keycloak.md)        |
| CSV, SAML metadata       | People and teams, one SAML app          | [Other sources](migration-other.md)      |
| IMAP, mbox, Apple Mail   | Mail                                    | [Other sources](migration-other.md#mail) |
| An OpenWorkspace backup  | Workspace and module data               | [Backups](configuration.md#restore)      |

## Cutover steps

1. Open the deployed workspace and create the first administrator with a
   passkey.
2. Import people and teams. Send each person their link from
   `openworkspace-invitations.csv`, through a channel they can already read.
3. Imported apps start disabled, with no access teams. For each one, in
   **Administration → Single sign-on apps**:
   1. Set the access teams.
   2. Give the app the workspace's issuer and client ID (OIDC) or IdP metadata
      (SAML).
   3. Rotate a confidential client's secret.
   4. Enable it and test a sign-in.
4. Switch mail delivery (see [Mail domains](deploy.md#mail-domains)). Keep the
   old mailboxes open.
5. Import the mail. After the switch, import again to pick up late deliveries.

## Signing in

Each command opens your browser to sign in to the workspace. You stay signed
in; `--login` signs in again. Choose the workspace with
`--workspace https://workspace.acme.com` or `OPENWORKSPACE_URL`.

- Importing people and apps needs a workspace administrator.
- Mail goes into the mailbox given with `--into`. People with the "Import
  mail" permission (all administrators) can import into any mailbox; everyone
  else only into their own.

## People and teams

- Active people with an address on the workspace's mail domains are invited.
  Their links are added to `openworkspace-invitations.csv`, or the file given
  with `--invites`.
- Groups become teams, and nested groups are flattened. A group with an
  address gets a mailing list.
- Passwords, passkeys, client secrets, administrator roles, MFA and policies
  don't carry over.
- It's a one-time import, not a sync. Running it again finishes an
  interrupted run and skips what already exists.
- If the workspace rejects an app, the command says why and imports the rest.
  Fix the app and run the command again.

## Mail

- Messages larger than 25 MiB are skipped.
- Imported mail isn't AI-sorted and doesn't trigger webhooks or
  notifications.
- Storage is about twice the mailbox size.
- To import several mailboxes at once, run one command per mailbox.
- If an import stops, run the same command again to continue. Progress is
  kept in `.openworkspace-import/` (or `--state-dir`).
- Mail imported twice, for example from Takeout and then over IMAP, is stored
  once.
