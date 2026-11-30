# Using the workspace

## People and sign-in

Everyone signs in with a passkey. There are no passwords.

To invite someone, create them under **People** with a personal address and
send them the one-time invitation link.

If someone loses their passkey, an administrator can create a one-hour
recovery link. Using it replaces their passkeys and signs them out everywhere.

Sessions end after 15 to 30 days without use.

## Mailboxes and shared inboxes

A person can have several addresses. Mailing lists deliver to their primary
one.

Under **Teams** you create team addresses. Each one is either:

- a shared inbox, which members open in the app, with read-only or
  read-and-send access, or
- a mailing list, which copies each message into every member's primary
  mailbox.

Your signature, under **Settings → Signature**, goes on mail from your own
addresses. A shared inbox can have one signature for everyone who sends from
it, set in its address's editor under **Teams**; `{name}` becomes the sender's
name. Signatures can hold images and can be left off new messages or off
replies and forwards. The composer opens with the signature in place, so you
can edit it per message. API callers ask for it with `includeSignature: true`.

### Aliases, forwards and catch-all

An address under **People** or **Teams** can also be:

- an **alias**, which delivers into another mailbox of the same person or
  team. Replies to mail sent to the alias come from the alias.
- a **forward**, which sends each message on, unchanged, to up to five
  outside addresses. Cloudflare emails each new address a confirmation link,
  and mail goes only to confirmed ones; the address editor shows each one's
  status, and **Save address** retries one Cloudflare couldn't add.
  Forwarding happens before spam filtering. It drops mail from senders blocked
  for everyone, and bounces mail that fails DMARC when the sender's domain
  asks for quarantine or reject. If nothing could be forwarded, the sender
  gets a bounce. A disabled person's forwards send nothing on.

An address with its own mailbox can be the **catch-all** for its domain (one
per domain): it also gets mail sent to addresses on that domain that don't
exist. Mail to `sam+anything@` goes to `sam@` when there's no address
`sam+anything@` itself. Deleting a mailbox deletes its aliases too.

The Everyone team includes everyone, at `all@`. You also use teams to choose
who can sign in to each [single sign-on app](sso.md).

Bounces, delays and spam complaints show on the sent message.

## Folders

You create, rename, delete and reorder your own mailbox's folders. A shared
inbox's folders, [AI sorting](#ai-sorting) and [rules](#rules) are changed
only by people who manage teams; members can still move conversations into its
folders.

By default, Spam deletes conversations 30 days after they arrive and Trash
keeps them until emptied; `Email({ retention })` changes both
([Configuration](configuration.md)). Members with send access can **Empty**
either folder for everyone in the mailbox.

## Sender warnings

Incoming mail shows whether the sender passed SPF, DKIM and DMARC, and warns
you about suspicious senders.

You can block a sender for your own mailbox. People with the "Block senders"
permission can block senders and whole domains for the workspace.

With a Spamhaus key ([Deploy](deploy.md#after-the-first-deploy)), the sending
server and the domains of links are also checked against Spamhaus blocklists.

## AI sorting

With the `classification` feature on ([Configuration](configuration.md#ai)),
incoming mail is checked for spam and filed into the mailbox's custom folders.

Open **Folders & AI sorting**, next to the mailbox's folders (on phones, the
gear at the end of the bottom bar), to create folders, write rules, and set how
confident the AI must be. Mail the AI can't place stays in Inbox.

The AI files only mail that starts a conversation; replies stay with their
conversation. A reply marked as spam is split off into its own conversation,
and **Not spam** puts it back.

**Report spam** and blocking a sender move only the reported messages to Spam,
not the whole thread. Moving mail into or out of Spam, in the app or a mail
app, teaches the classifier for the whole workspace; **Not spam** also trusts
the sender. A trusted sender skips AI spam checks only when their domain passed
DMARC.

## Rules

Rules live in the **Rules** tab of **Folders & AI sorting**. Members can read
a shared inbox's rules; only people who manage teams change them. **Filter
messages like this** in a message's menu starts a rule from that sender.

A rule matches on sender (address or domain), recipient (To, Cc or the
delivery address, so Bcc and forwarded mail count), subject, mailing list or
attachments, with all or any of its conditions. It can move mail to a folder,
archive it, send it to Trash or Spam, keep it out of Spam, or mark it read for
everyone. Rules run in order on new mail, and a rule can stop the ones after
it. **Test on recent mail** checks it against the last 500 incoming messages.

Rules run before AI sorting; when a rule picks a place, the AI only checks for
spam. An AI spam verdict stands unless a rule says **Never send to Spam**.
Blocked senders always go to Spam, and no rule runs for them. Like AI
sorting, rules move only mail that starts a conversation, except that a thread
a rule archived stays archived when more of its mail matches.

## Drafts

What you write is saved as a draft as you type and when you leave the
composer. Drafts are yours alone, even in a shared mailbox, and wait in the
**Drafts** folder; a reply draft opens in its conversation. A conversation
keeps one reply draft. Sending or discarding deletes the draft. Mail apps see
the same drafts ([MCP and JMAP](mcp-and-jmap.md)).

## Attachments

PDFs open in a built-in viewer. Word, Excel, PowerPoint, OpenDocument and RTF
files up to 20 MiB open there too, once converted in the background. Older
messages aren't converted.

With the `translation` feature on, **Translate** in the viewer translates the
page in place. Scanned images can't be translated.

## Notifications

Turn on push notifications for a device under **Settings → Notifications**
(under Account), then choose which mailboxes send them under **Settings → Mail
→ Notifications**. Every app's notifications reach the devices you turned on.
On iPhone and iPad, add OpenWorkspace to the Home Screen first, then turn them
on from the installed app. Signing out, or revoking that device's session under
**Settings → Sessions**, stops them there.

## Settings

| Page                 | What it holds                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------ |
| Profile              | Your profile photo (JPEG, PNG, WebP or GIF, up to 2 MB)                                                |
| Appearance           | Light, dark, or your device's theme                                                                    |
| Notifications        | Push notifications on this device, for every app                                                       |
| Sessions             | Where you're signed in. Revoke a session to sign that browser out and stop its notifications.          |
| MCP                  | How to connect an AI agent ([MCP and JMAP](mcp-and-jmap.md))                                           |
| Connected apps       | The apps you approved ([MCP and JMAP](mcp-and-jmap.md#connected-apps))                                 |
| Mail → Notifications | Which mailboxes send you new-mail notifications                                                        |
| Signature            | Your signature for mail from your own addresses, and whether new messages, replies and forwards get it |
| Auto-reply           | Automatic replies from your own mailboxes while you're away ([Auto-reply](#auto-reply))                |
| Mail apps            | The address for mail apps ([MCP and JMAP](mcp-and-jmap.md#connect-a-jmap-mail-client))                 |

## Auto-reply

An address with its own mailbox can answer incoming mail automatically, for
dates you pick or until turned off. It has two messages, each optional: one
for people at the workspace's mail domains, and one for everyone else (or only
people the mailbox has written to). No signature is added. Each sender gets at
most one reply every four days, unless you change that.

Set your own under **Settings → Auto-reply**; while it runs, a banner in Mail
turns it off. A shared inbox's is set in its address's editor under **Teams**,
and anyone's under **People**.

Mail to an alias or plus address is answered. Mail the catch-all took,
mailing lists, bounces, other auto-replies, calendar mail, and mail in Spam or
Trash isn't. Replies aren't kept in Sent.

## Administration

Under **Administration** you manage people, teams, branding (the workspace's
name and logo), [single sign-on apps](sso.md), [webhooks](webhooks.md),
[connected apps](mcp-and-jmap.md#connected-apps),
[backups](configuration.md#backups), and the
[mail archive](configuration.md#mail-archive) if it's on.

You can let members manage people, teams, single sign-on apps, webhooks,
blocked senders, mail import, or the mail archive. A member can only manage
people whose permissions they also hold. Only administrators manage administrators, and the
last one can't be demoted.

To bring in existing mail, see [Migration](migration.md).
