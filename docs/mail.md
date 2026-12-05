# Using the workspace

## People and sign-in

Everyone signs in with a passkey. There are no passwords. A workspace can take
only passkeys that stay on one device, such as a security key
([Configuration](configuration.md#props)).

To invite someone, create them under **People** with a personal address and
send them the one-time invitation link.

If someone loses their passkey, an administrator can create a recovery link.
It works for one hour, replaces their passkeys and signs them out everywhere.

Sessions end after 15 to 30 days without use. In browsers that support
Device Bound Session Credentials (Chrome on a computer with a TPM), the
session is bound to the device: a session cookie copied off it signs in no
one elsewhere. A workspace can keep only such sessions
([Configuration](configuration.md#props)).

## Mailboxes and shared inboxes

A person can have several addresses. Mailing lists deliver to their primary
one.

Under **Teams** you create team addresses. Each is either:

- a **shared inbox**, which members open in the app, with read-only or
  read-and-send access, or
- a **mailing list**, which copies each message to every member's primary
  mailbox.

The Everyone team includes everyone, at `all@`. You use teams to choose who
can use each [single sign-on app](sso.md).

Bounces, delays and spam complaints show on the sent message.

### Signatures

Set yours under **Settings → Signature**; it goes on mail from your own
addresses. A shared inbox can have one signature for everyone, set in its
address's editor under **Teams**, where `{name}` becomes the sender's name.

Signatures can hold images and be left off new messages, or off replies and
forwards. You can edit it in each message.

### Aliases, forwards and catch-all

An address under **People** or **Teams** can also be:

- an **alias**, which delivers into another mailbox of the same person or
  team. Replies come from the alias.
- a **forward**, which sends each message on, unchanged, to up to five outside
  addresses. Each new address gets a confirmation link and receives mail only
  once confirmed. The address editor shows each one's status; **Save address**
  retries one that failed to be added.

Forwarding happens before spam filtering, but mail from senders blocked for
everyone isn't forwarded. If nothing could be forwarded, the sender gets a
bounce. A disabled person's forwards send nothing.

An address with its own mailbox can be its domain's **catch-all** (one per
domain). It gets mail sent to addresses on that domain that don't exist.

Mail to `sam+anything@` goes to `sam@`, unless `sam+anything@` exists.
Deleting a mailbox deletes its aliases too.

## Folders

You create, rename, delete and reorder your own mailbox's folders. A shared
inbox's folders, [AI sorting](#ai-sorting) and [rules](#rules) are changed only
by people who manage teams. Members can still move conversations into its
folders.

Conversations in Spam are deleted 30 days after arriving. Trash keeps them
until emptied. Both can be changed ([Configuration](configuration.md#props)). Members
with send access can **Empty** either folder for everyone in the mailbox.

## Sender warnings

Incoming mail shows whether the sender passed SPF, DKIM and DMARC, and warns
you about suspicious senders.

You can block a sender for your own mailbox. People with the "Block senders"
permission can block senders and whole domains for the workspace.

With a Spamhaus key ([Deploy](deploy.md#after-the-first-deploy)), the sending
server and link domains are also checked against Spamhaus blocklists.

## AI sorting

With the `classification` feature on ([Configuration](configuration.md#ai)),
incoming mail is checked for spam and filed into the mailbox's custom folders.
Mail the AI can't place stays in Inbox.

Open **Folders & AI sorting**, next to the mailbox's folders (on phones, the
gear at the end of the bottom bar), to create folders, write rules, and set how
sure the AI must be.

- The AI files only mail that starts a conversation. Replies stay with their
  conversation.
- A reply marked as spam is split into its own conversation. **Not spam** puts
  it back.
- **Report spam** and blocking a sender move only those messages to Spam, not
  the whole thread.
- Moving mail into or out of Spam, in the app or a mail app, teaches the AI for
  the whole workspace.
- **Not spam** also trusts the sender. A trusted sender skips the AI spam check
  only if their domain passed DMARC.

## Rules

Rules are in the **Rules** tab of **Folders & AI sorting**. **Filter messages
like this** in a message's menu starts a rule from that sender. Members can
read a shared inbox's rules; only people who manage teams change them.

A rule matches on all or any of: sender (address or domain), recipient (To, Cc
or the delivery address, so Bcc and forwarded mail count), subject, mailing
list, or attachments. It can move mail to a folder, archive it, send it to
Trash or Spam, keep it out of Spam, or mark it read for everyone.

Rules run in order on new mail, and a rule can stop the ones after it. **Test
on recent mail** checks a rule against the last 500 incoming messages.

- Rules run before AI sorting. If a rule picks a place, the AI only checks for
  spam.
- An AI spam verdict stands unless a rule says **Never send to Spam**.
- Blocked senders always go to Spam, and no rule runs for them.
- Rules move only mail that starts a conversation. But a thread a rule
  archived stays archived when more of its mail matches.

## Drafts

Drafts save as you type and when you leave the composer. They wait in
**Drafts**; a reply draft opens in its conversation, and each conversation
keeps one. Drafts are yours alone, even in a shared mailbox. Sending or
discarding deletes the draft. Mail apps see the same drafts
([MCP and JMAP](mcp-and-jmap.md)).

If OpenWorkspace is installed as an app, sharing text, a link or files to it
from another app starts a new message. If another workspace app can take them
too, you pick one.

## Attachments

PDFs open in a built-in viewer. So do Word, Excel, PowerPoint, OpenDocument
and RTF files up to 20 MiB, once converted in the background. Older messages
aren't converted.

With the `translation` feature on, **Translate** in the viewer translates the
page in place. Scanned images can't be translated.

## Notifications

Turn on push notifications for a device under **Settings → Notifications**,
and choose which mailboxes send them. Notifications from every app reach that
device.

On iPhone and iPad, add OpenWorkspace to the Home Screen first, then turn them
on from the installed app. Signing out, or revoking the device's session under
**Settings → Sessions**, stops them.

## Settings

| Page           | What it holds                                                                          |
| -------------- | -------------------------------------------------------------------------------------- |
| Profile        | Your photo (JPEG, PNG, WebP or GIF, up to 2 MB)                                        |
| Appearance     | Light, dark, or your device's theme                                                    |
| Notifications  | Push notifications on this device, and which mailboxes send them                       |
| Sessions       | Where you're signed in. Revoking one signs it out and stops notifications.             |
| MCP            | How to connect an AI agent ([MCP and JMAP](mcp-and-jmap.md))                           |
| Connected apps | Apps you approved ([MCP and JMAP](mcp-and-jmap.md#connected-apps))                     |
| Signature      | Your signature, and whether new messages, replies and forwards get it                  |
| Auto-reply     | Automatic replies while you're away ([Auto-reply](#auto-reply))                        |
| Mail apps      | The address for mail apps ([MCP and JMAP](mcp-and-jmap.md#connect-a-jmap-mail-client)) |

## Auto-reply

An address with its own mailbox can answer mail automatically, for dates you
pick or until you turn it off.

Set yours under **Settings → Auto-reply**; while it runs, a banner in Mail
turns it off. A shared inbox's is set in its address's editor under **Teams**,
and anyone's under **People**.

It has two optional messages, one for people at the workspace's mail domains
and one for everyone else (or only people the mailbox has written
to). No signature is added. Each sender gets at most one reply every four
days, unless you change that. Replies aren't kept in Sent.

Mail to an alias or plus address gets a reply. Mail the catch-all took,
mailing lists, bounces, other auto-replies, calendar mail, and mail in Spam or
Trash don't.

## Administration

Under **Administration** you manage people, teams, branding (name and logo),
[single sign-on apps](sso.md), [webhooks](webhooks.md),
[connected apps](mcp-and-jmap.md#connected-apps),
[backups](configuration.md#backups), and the
[mail archive](configuration.md#mail-archive) if it's on.

You can let members manage people, teams, single sign-on apps, webhooks,
blocked senders, mail import, or the mail archive. A member can manage only
people whose permissions they also hold. Only administrators manage
administrators, and the last one can't be demoted.

To bring in existing mail, see [Migration](migration.md).
