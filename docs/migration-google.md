# Migrate from Google Workspace

Bring over people and groups with `import people`, apps that use Google for
SAML sign-in with `import idp saml`, and mail from Takeout or over IMAP. See
[Migration](migration.md) for the cutover steps.

## People and teams

```sh
bunx @open-workspace/create import people --google-credentials key.json --admin admin@acme.com \
  --workspace https://workspace.acme.com --dry-run
```

The command reads your Google directory with credentials from your own Google
Cloud project, either a service account or an OAuth client.

### A service account

This needs no browser.

1. In [console.cloud.google.com](https://console.cloud.google.com), create a
   project and enable the **Admin SDK API**. For `--group-settings`, also
   enable the **Groups Settings API**.
2. Under **IAM & Admin → Service accounts**, create an account and add a JSON
   key under **Keys**. Newer Google organizations block key creation by
   default; allow it for this project.
3. In the [Admin console](https://admin.google.com), open **Security → Access
   and data control → API controls → Domain-wide delegation → Add new**. Enter
   the service account's client ID and these scopes:
   `https://www.googleapis.com/auth/admin.directory.user.readonly,https://www.googleapis.com/auth/admin.directory.group.readonly,https://www.googleapis.com/auth/admin.directory.group.member.readonly`.
   For `--group-settings`, add `https://www.googleapis.com/auth/apps.groups.settings`.
4. Run the command with `--google-credentials key.json --admin <a super administrator>`.
5. Delete the key when you're done.

### An OAuth client

You sign in as a Google Workspace administrator.

1. In a Google Cloud project, enable the same APIs.
2. Set up the **OAuth consent screen** as **Internal**.
3. Create **Credentials → OAuth client ID → Desktop app** and download the
   JSON.
4. Run the command with `--google-credentials client.json`. A browser opens
   for the Google sign-in.

If you manage several Google Workspace customers, pick one with
`--customer <id>`.

### What carries over

- Each active user is invited with the same address. Their aliases on your mail
  domains deliver to their mailbox. Suspended and archived users are skipped
  unless you pass `--include-suspended`.
- Each group becomes a team. Its first address on a workspace domain becomes a
  mailing list, or a shared inbox with `--groups inbox`; its other addresses
  deliver there too.
- With `--group-settings`, collaborative inboxes become shared inboxes, and a
  group no one may send as gets a read-only one. Groups that need moderation,
  or whose posting rules can't be matched, become teams without the address;
  the dry run lists them.
- An alias or handle that's already taken is reported and skipped.
- Google administrators are listed for you to promote by hand.

Changes made in Google after the import don't carry over.

## SAML apps

For each app that signs in with Google over SAML, get the app's **service
provider metadata XML** (not Google's IdP metadata) and run:

```sh
bunx @open-workspace/create import idp saml --file portal-sp.xml \
  --workspace https://workspace.acme.com --dry-run
```

It takes the entity ID, ACS URL, NameID format, and the signing certificate
when there is one. Check its warnings before you enable the app.

## Mail from Takeout

```sh
bunx @open-workspace/create import mbox ~/Downloads/Takeout/Mail \
  --workspace https://workspace.acme.com --into ada@acme.com
```

1. Go to [takeout.google.com](https://takeout.google.com) and choose
   **Deselect all**.
2. Tick **Mail**, keeping all of its data.
3. Choose **Next step**, then **Export once**, with the largest file size.
4. Wait for Google's email with the download link (hours to days) and unpack
   the archive.

Pass the `.mbox` file, or the `Takeout` folder for all of them. A Google
Workspace administrator may have turned Takeout off.

| Option                     | What it does                                                 |
| -------------------------- | ------------------------------------------------------------ |
| `--dry-run`                | Shows what would go where, without importing                 |
| `--skip spam,trash`        | Leaves those messages out                                    |
| `--archived-labels folder` | Keeps labelled, archived incoming mail in its label's folder |
| `--folder-priority "A,B"`  | Which labels win when a thread has several                   |
| `--map jobs.csv`           | Imports many files at once, with rows of `mbox path,target`  |

## Mail over IMAP

Gmail doesn't accept your normal password over IMAP, so create an app password:

1. Turn on 2-Step Verification at
   [myaccount.google.com/security](https://myaccount.google.com/security).
2. Create an app password at
   [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords).
3. In Gmail, open **Settings → See all settings → Forwarding and POP/IMAP**
   and check that IMAP is on. Under **Labels**, keep **Show in IMAP** on for
   **All Mail**.

```sh
GMAIL_APP_PASSWORD=… bunx @open-workspace/create import imap \
  --host imap.gmail.com --user ada@acme.com --password-env GMAIL_APP_PASSWORD \
  --workspace https://workspace.acme.com --into ada@acme.com
```

If app passwords are off for your account, use `--access-token` or Takeout.
Spam and Trash aren't imported over IMAP. Gmail sends about 2.5 GB a day, so
for a larger mailbox run the command again the next day.

## Labels and threads

A Gmail message can have many labels. In the workspace a conversation is in one
place: Inbox, Archive, Spam or Trash, and in the Inbox it can be in one custom
folder.

| Gmail                          | In the workspace                          |
| ------------------------------ | ----------------------------------------- |
| A thread                       | One conversation                          |
| Inbox                          | Inbox                                     |
| No Inbox label                 | Archive                                   |
| Spam, Trash                    | Spam, Trash                               |
| Sent                           | Sent mail                                 |
| Your labels                    | One custom folder per thread in the Inbox |
| Read and unread                | Read and unread                           |
| Drafts, Chats                  | Skipped                                   |
| Starred, Important, Categories | Dropped                                   |

A thread with several labels goes to the first one in `--folder-priority`,
otherwise to the label most of its messages have. A mailbox can have up to 100
custom folders.

Mail that a filter labelled and kept out of the Inbox goes to Archive, without
the label. With `--archived-labels folder` it goes to the label's folder
instead.
