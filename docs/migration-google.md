# Migrate from Google Workspace

Import people, groups, SAML apps and mail. See [Migration](migration.md) for
the cutover steps.

## People and teams

```sh
bunx @open-workspace/create import people --google-credentials key.json --admin admin@acme.com \
  --workspace https://workspace.acme.com --dry-run
```

The command needs credentials from your own Google Cloud project: a service
account or an OAuth client.

### A service account

This needs no browser.

1. In [console.cloud.google.com](https://console.cloud.google.com), create a
   project and enable the **Admin SDK API**. For `--group-settings`, also
   enable the **Groups Settings API**.
2. Under **IAM & Admin → Service accounts**, create an account and add a JSON
   key under **Keys**. If your organization blocks key creation, allow it for
   this project.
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
4. Run the command with `--google-credentials client.json` and sign in to
   Google in the browser.

If you manage several Google Workspace customers, choose one with
`--customer <id>`.

### What carries over

- Each active user is invited with the same address, and their aliases on
  your mail domains deliver to them. Suspended and archived users are skipped
  unless you pass `--include-suspended`.
- Each group becomes a team. Its first address on a workspace domain becomes a
  mailing list, or a shared inbox with `--groups inbox`. Its other addresses
  deliver there too.
- With `--group-settings`, collaborative inboxes become shared inboxes, and a
  group no one may send as gets a read-only one. Groups that need
  moderation, or whose posting rules can't be matched, become teams without the
  address. The
  dry run lists them.
- An alias or handle that's already taken is reported and skipped.
- Google administrators are listed for you to promote by hand.

## SAML apps

Import each app that signs in with Google over SAML as in
[SAML apps](migration-other.md#saml-apps). Use the app's **service provider
metadata XML**, not Google's IdP metadata.

## Mail from Takeout

1. Go to [takeout.google.com](https://takeout.google.com) and choose
   **Deselect all**.
2. Tick **Mail**, keeping all of its data.
3. Choose **Next step**, then **Export once**, with the largest file size.
4. Wait for Google's email with the download link (hours to days) and unpack
   the archive.
5. Run the import. Pass one `.mbox` file, or the `Takeout` folder for all of
   them:

```sh
bunx @open-workspace/create import mbox ~/Downloads/Takeout/Mail \
  --workspace https://workspace.acme.com --into ada@acme.com
```

A Google Workspace administrator may have turned Takeout off.

| Option                     | What it does                                                 |
| -------------------------- | ------------------------------------------------------------ |
| `--dry-run`                | Shows what would go where, without importing                 |
| `--skip spam,trash`        | Leaves those messages out                                    |
| `--archived-labels folder` | Keeps labelled, archived incoming mail in its label's folder |
| `--folder-priority "A,B"`  | Which labels win when a thread has several                   |
| `--map jobs.csv`           | Imports many files at once, with rows of `mbox path,target`  |

## Mail over IMAP

Gmail doesn't accept your normal password over IMAP. Create an app password:

1. Turn on 2-Step Verification at
   [myaccount.google.com/security](https://myaccount.google.com/security).
2. Create an app password at
   [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords).
3. In Gmail, open **Settings → See all settings → Forwarding and POP/IMAP**
   and check that IMAP is on. Under **Labels**, keep **Show in IMAP** on for
   **All Mail**.
4. Run the import:

```sh
GMAIL_APP_PASSWORD=… bunx @open-workspace/create import imap \
  --host imap.gmail.com --user ada@acme.com --password-env GMAIL_APP_PASSWORD \
  --workspace https://workspace.acme.com --into ada@acme.com
```

- If app passwords are off for your account, use `--access-token` or Takeout.
- Spam and Trash aren't imported over IMAP.
- Gmail sends about 2.5 GB a day. For a larger mailbox, run the command again
  the next day.

## Labels and threads

A Gmail message can have many labels. A workspace conversation is in one
place: Inbox, Archive, Spam or Trash, plus at most one custom folder in the
Inbox.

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

- A thread with several labels goes to the first one in `--folder-priority`.
  Otherwise it goes to the label most of its messages have.
- A mailbox can have up to 100 custom folders.
- Mail a filter labelled and kept out of the Inbox goes to Archive, or to the
  label's folder with `--archived-labels folder`.
