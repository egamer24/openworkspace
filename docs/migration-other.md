# Migrate from other sources

Import people and teams from a CSV file, SAML apps from their metadata, and
mail over IMAP or from mbox files. See [Migration](migration.md) for the
cutover steps.

## People and teams from CSV

Use this header. A user needs an email. A group may leave it empty. The last
column lists parent groups, separated by semicolons.

```csv
type,name,email,groups
group,Engineering,,
group,Design,design@acme.com,Engineering
user,Ada Moss,ada@acme.com,Design
```

```sh
bunx @open-workspace/create import idp csv --file directory.csv \
  --workspace https://workspace.acme.com --dry-run
```

## SAML apps

Get the app's **service provider metadata XML**. Run this once per app:

```sh
bunx @open-workspace/create import idp saml --file portal-sp.xml \
  --workspace https://workspace.acme.com --dry-run
```

It reads the entity ID, ACS URL, NameID format and, if it has one, the signing certificate. Check its warnings before you enable the app.

## Mail

### IMAP

```sh
bunx @open-workspace/create import imap \
  --host imap.fastmail.com --user ada@acme.com --password-env IMAP_PASSWORD \
  --workspace https://workspace.acme.com --into ada@acme.com
```

- Sign in to the old server with a password, from the variable named by
  `--password-env` or typed when asked, or an OAuth token with
  `--access-token`.
- To import many accounts, pass `--map accounts.csv` with rows of
  `user,target[,password]`.
- Inbox, Sent, Spam, Trash and Archive go to the matching places. Other
  folders go to Archive, or keep their folder with
  `--archived-labels folder`.
- Drafts and messages marked deleted are skipped.

For Gmail, see [Google Workspace](migration-google.md#mail-over-imap).

### mbox files

```sh
bunx @open-workspace/create import mbox ~/Mail/export \
  --workspace https://workspace.acme.com --into ada@acme.com
```

- Pass `.mbox` files, an Apple Mail `.mbox` package, or a folder of them.
- Mail goes to Archive, or to `--placement inbox|archive|spam|trash|sent`.
  With `--placement inbox`, `--folder Name` puts it in a folder.
- Thunderbird's read flags are kept. Its deleted messages are skipped.

For Google Takeout, see [Google Workspace](migration-google.md#mail-from-takeout).
