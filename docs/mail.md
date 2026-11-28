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

Each shared inbox can have one signature, set in its address's editor under
**Teams** and saved with **Save address**: everyone sending from it gets the
same one, with `{name}` replaced by the sender's name. A shared inbox without
one adds no signature. Your own signature, under **Settings → Signature**,
goes on mail from your own addresses. Both can hold images and can be left
off new messages or off replies and forwards. A new message, reply or forward
opens with the signature already in it, so you can change or delete it for
that message. API callers ask for it with `includeSignature: true`.

### Aliases, forwards and catch-all

An address under **People** or **Teams** can also be:

- an **alias**, which delivers into another mailbox of the same person or
  team. Replies to mail sent to the alias come from the alias.
- a **forward**, which sends each message on, unchanged, to up to five
  outside addresses. Cloudflare emails each new address a link to confirm
  it, and mail goes only to confirmed ones; the address editor shows which
  are **Confirmed** and which are **Waiting for confirmation**. If
  Cloudflare couldn't add one, it shows **Not added to Cloudflare**, and
  **Save address** tries again. Forwarding happens as mail arrives, before
  any spam filtering, so it drops mail from senders blocked for everyone,
  never sends mail back to its sender, and doesn't forward a message
  forwarded three times already. Mail that fails DMARC is refused with a
  bounce when its domain asks receivers to quarantine or reject such mail;
  under `p=none` it is forwarded, and the destination's own filtering judges
  it. If no destination is confirmed, or every forward fails, the sender
  gets a bounce. A disabled person's forwards send nothing on; their mail
  bounces.

An address with its own mailbox can be the **catch-all** for its domain (one
per domain): it also gets mail sent to addresses on that domain that don't
exist. Mail to `sam+anything@` goes to `sam@` when there's no address
`sam+anything@` itself. Deleting a mailbox deletes its aliases too.

The Everyone team includes everyone, at `all@`. You also use teams to choose
who can sign in to each [single sign-on app](sso.md).

Bounces, delays and spam complaints show on the sent message.

## Folders

You create, rename, delete and reorder your own mailbox's folders. A shared
inbox's folders and [AI sorting](#ai-sorting), like its [rules](#rules), are
changed only by people who manage teams; its members still move conversations
into them. Inbox always stays first. On
phones, the bar at the bottom switches mailboxes and scrolls through the
folders.

Conversations in Spam are deleted permanently 30 days after they arrive
there, by default. Trash keeps mail until someone empties it. The deployment
sets both with `Email({ retention })` ([Configuration](configuration.md)). In
Trash and Spam, a line above the list says how long mail stays, and members
with send access can **Empty** the folder for everyone in the mailbox.

## Sender warnings

Incoming mail shows whether the sender passed SPF, DKIM and DMARC, and warns
you about suspicious senders.

You can block a sender for your own mailbox. People with the "Block senders"
permission can block senders and whole domains for the workspace.

With a Spamhaus key ([Deploy](deploy.md#after-the-first-deploy)), the sending
server and the domains of links in each message are also checked against Spamhaus
blocklists.

## AI sorting

With the `classification` feature on ([Configuration](configuration.md#ai)),
incoming mail is checked for spam and filed into the mailbox's custom folders.

Open **Folders & AI sorting**, next to the mailbox's folders (on phones, the
gear at the end of the bottom bar), to create folders, write rules, and set how
confident the AI must be. Mail the AI can't place stays in Inbox.

The AI files a reply only if the conversation has no earlier mail from
others, such as a thread you started; otherwise the reply stays wherever its
conversation is. A reply put in Spam gets a conversation of its own, so the
one it answers stays where it is. When you take it out of Spam (**Not spam**,
or moving it to Inbox from the app or a mail app), it goes back into that
conversation and the conversation returns to Inbox, unless that conversation
is in Trash or Spam; then it stays on its own in Inbox.

**Report spam** and blocking a sender (with existing mail) do the same: the
reported or blocked messages go to Spam on their own, and your replies and
other people's messages in the thread stay where they are. Moving a
conversation into or out of Spam, in the app or a mail app, counts as
reporting it or as **Not spam**: the classifier learns from it, here and in
the rest of the workspace, and Not spam trusts the sender.

## Rules

The **Rules** tab in **Folders & AI sorting** holds a mailbox's rules. You add,
test, reorder and turn off your own mailbox's rules. A shared inbox's rules act
on everyone's mail, so its members can read them, and only people who manage
teams change them. **Filter
messages like this** in a message's menu opens a new rule with its sender (and
mailing list, for list mail) filled in. Each rule matches on the sender
(address or domain), the recipient (To, Cc, or the address the mail was
delivered to, so Bcc'd and forwarded mail counts), subject, mailing list or
attachments, with all or any of its conditions. It can move mail to a custom
folder, archive it, move it to Trash or Spam, keep it out of Spam, or mark it
read for everyone. Rules run in order on new mail, and a rule can stop the ones
after it. **Test on recent mail** shows how many of the last 500 incoming
messages would match. A rule whose folder was deleted shows **Folder deleted**
until you pick another one.

Rules don't use AI. They run before AI sorting. When a matching rule picks a
folder, Archive, Trash or Spam, the AI only checks for spam. A rule's Spam
always applies, and an AI spam verdict stands unless a rule says **Never send
to Spam**. Blocked senders go to Spam whatever the rules say, and no rule runs
for them. Like AI sorting, moving and archiving apply only to mail that
starts a conversation, but a thread a rule archived stays in Archive when more
of its mail matches the rule (a notification thread, say). Otherwise new mail
brings its thread back from Archive or Trash. A message a rule puts in Spam or
Trash gets its own conversation and goes back into the thread it answers when
you take it out; mail that isn't spam naming a thread in Spam gets its own
conversation in Inbox.

A sender you trust skips AI spam sorting only when their domain's DMARC check
passed, since anyone can put a trusted address in From.

## Drafts

What you write is saved as a draft a couple of seconds after you stop typing,
and again when you close the composer, leave the conversation, switch tabs or
close the page; leaving while a save is still pending asks first. A composer
holding nothing but your signature isn't saved. Drafts are yours alone, even
in a shared mailbox, and wait in the **Drafts** folder after Sent: a new
message or forward opens in the composer, a reply opens its conversation with
the reply box as you left it. Other folders show **Draft** next to a
conversation you started a reply in. A conversation keeps one reply draft:
replying to another message in it asks before discarding the one you started.
The open composer is in the address (`?compose=…`), so reloading reopens it.
Sending deletes the draft; so does the trash button in the composer, **×** on
a reply, or selecting drafts in Drafts and discarding them. Drafts keep their
attachments, inline images and signature images for as long as the draft
exists, though uploads not yet finished when you close the composer are
dropped. If the same draft is open in two windows, only the first one to save
keeps saving. Mail apps see the same drafts in their Drafts mailbox (see
[MCP and JMAP](mcp-and-jmap.md)).

## Attachments

PDFs open in a built-in viewer. Word, Excel, PowerPoint, OpenDocument and RTF
files up to 20 MiB open there too, once converted in the background. Older
messages aren't converted.

With the `translation` feature on, **Translate** in the viewer translates the
page in place. Scanned images can't be translated.

## Notifications

Turn on push notifications under **Settings → Notifications** and choose which
mailboxes send them. On iPhone and iPad, add OpenWorkspace to the Home Screen
first, then turn them on from the installed app. Signing out, or revoking that
device's session under **Settings → Sessions**, stops them there; a session that
simply expires keeps them.

## Settings

| Page           | What it holds                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------ |
| Profile        | Your profile photo (JPEG, PNG, WebP or GIF, up to 2 MB)                                                |
| Appearance     | Light, dark, or your device's theme                                                                    |
| Sessions       | Where you're signed in. Revoke a session to sign that browser out and stop its notifications.          |
| MCP            | How to connect an AI agent ([MCP and JMAP](mcp-and-jmap.md))                                           |
| Connected apps | The apps you approved ([MCP and JMAP](mcp-and-jmap.md#connected-apps))                                 |
| Notifications  | Push notifications on this device, and which mailboxes send them                                       |
| Signature      | Your signature for mail from your own addresses, and whether new messages, replies and forwards get it |
| Auto-reply     | Automatic replies from your own mailboxes while you're away ([Auto-reply](#auto-reply))                |
| Mail apps      | The address for mail apps ([MCP and JMAP](mcp-and-jmap.md#connect-a-jmap-mail-client))                 |

## Auto-reply

An address with its own mailbox can answer incoming mail automatically, from
a start to an end you pick, or until turned off. It has two messages, each of
which can be off: one for people at the workspace's mail domains and one for
everyone else, or only for people the mailbox has written to. Messages can
hold images; no signature is added. Each sender gets at most one reply every
few days (four unless changed).

You set your own under **Settings → Auto-reply**; while it runs, a banner in
Mail turns it off. A shared inbox's is set in its address's editor under
**Teams**, and anyone's under **People**, saved with **Save address**. Mail to
an alias is answered from the alias by its mailbox's auto-reply; mail through
a plus address is answered too. Mail the catch-all took isn't, since the reply
would give the mailbox's own address to whoever guessed at the domain. Copies
of mailing list posts, mail from other lists, bounces, other automatic
replies, calendar mail, and mail in Spam or Trash never are either. The
message for people at the workspace goes only to a sender whose domain passed
DMARC and who gets the reply at that same domain. Replies are marked `Auto-Submitted:
auto-replied` and aren't kept in Sent.

## Administration

Under **Administration** you manage people, teams, branding (the workspace's
name and logo), [single sign-on apps](sso.md), [webhooks](webhooks.md),
[connected apps](mcp-and-jmap.md#connected-apps),
[backups](configuration.md#backups), and the
[mail archive](configuration.md#mail-archive) if it's on.

You can let members manage people, teams, single sign-on apps, webhooks,
blocked senders, mail import, or the mail archive. A member can only manage people whose
permissions they also hold. Only administrators manage administrators, and the
last one can't be demoted.

To bring in existing mail, see [Migration](migration.md).
