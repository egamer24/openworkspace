# MCP and JMAP

AI agents connect to the workspace over [MCP](https://modelcontextprotocol.io),
and mail apps over [JMAP](https://jmap.io). Both sign in through the browser,
and you approve what each one may do. There are no personal access tokens.

An app acts as you, and can never do more than you can. If you lose access to a
mailbox, the app loses it too.

## Connect an MCP client

1. Add this server URL to your AI client:

   ```text
   https://mail.example.com/mcp
   ```

2. The client opens a browser. Sign in and approve the access it asks for.

**Settings → MCP** shows ready-made setups for common clients.

A client identifies itself with a metadata document at its own URL, as
Claude Code and ChatGPT do, or registers itself. A client whose document
names `private_key_jwt` signs its token requests with the keys the document
lists. Clients may also ask for `openid`, `profile` and `email`, to know
whose workspace they reached; scopes they may not have are left out rather
than refused. Browser-based clients such as MCP Inspector can sign in and
connect too: the MCP endpoint answers any origin, since it takes only the
access token, never a cookie.

Agents can read, send, reply to and organize mail, including attachments. With
an `admin.*` scope, they can also use the administration tools that match your
own permissions.

## Events

An agent can also wait for things to happen instead of asking, with the MCP
[Events](https://modelcontextprotocol.io/extensions/events/overview)
extension. It needs a client on protocol revision 2026-07-28.

| Event                                                   | Who gets it                                  |
| ------------------------------------------------------- | -------------------------------------------- |
| `email.received`, `email.sent`                          | `mail.read`, for the mailboxes you can open  |
| `user.joined`, `user.updated`, `user.deleted`           | `people.read`, if you manage people          |
| `mailbox.created`, `mailbox.updated`, `mailbox.deleted` | `people.read`, if you manage people or teams |

An event carries only enough to tell what happened, such as the sender and
subject of a message; the agent reads the rest with tools. `email.received`
leaves out mail in Spam unless the subscription sets `includeSpam`, and can
be narrowed to `mailboxes` and a sender (`from`, an address or a domain).

All three delivery modes work: polling, a stream (push), and webhooks the
client registers. Events are kept for a week, so a client away for less
resumes from its cursor without losing any. A webhook subscription lasts up
to a day unless refreshed; its URL must answer the verification challenge
first, and one person may hold 20. Losing access ends a subscription; a
stream also ends when its access token expires or is revoked, and the
client reconnects with a new one.

## Connect a JMAP mail client

The JMAP session URL is:

```text
https://mail.example.com/.well-known/jmap
```

You'll also find it under **Settings → Mail apps**. Each mailbox you can open
shows up as a separate account in the app.

Only JMAP apps that sign in through the browser can connect. Apps that use IMAP
and SMTP with a password, such as Apple Mail, Outlook or Gmail, can't.

JMAP apps can search, read, move, delete and mark mail as read, send mail with
attachments, import messages (`Email/import`), and get push updates. What works
differently from other servers:

- Moving a message moves its whole conversation.
- Folders work like labels inside the Inbox, as in the web app.
- Read/unread is the only flag that's stored.
- `Email/import` needs `mail.organize` and works only in your own mailboxes.
  A message imported before is `alreadyExists`.
- Drafts are the same ones the web app lists. A draft can't be edited in place;
  apps replace it with a new one, as they usually do.
- An app away for more than the mailbox's last 100,000 changes resyncs fully.

## Scopes

An app gets only the scopes it asks for and you approve, and only as far as
your own role allows. The consent screen lets you uncheck any of them;
`admin.*` scopes start unchecked. Most apps ask for every scope the server
suggests, so you choose on that screen. Next time the app asks, it starts
from your earlier answers.

| Scope                                                                                                       | Lets the app                                                                                   |
| ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `mail.read`                                                                                                 | Read mail in the mailboxes you can open                                                        |
| `mail.send`                                                                                                 | Send, reply and forward from the mailboxes you can send from                                   |
| `mail.organize`                                                                                             | Mark as read, move, report spam, import mail, and manage folders and blocked senders           |
| `people.read`                                                                                               | See people, teams and mailboxes, if you manage something                                       |
| `admin.people`, `admin.teams`, `admin.apps`, `admin.webhooks`, `admin.blocked_senders`, `admin.import_mail` | Use the matching permission, if you hold it                                                    |
| `admin.workspace`                                                                                           | Administrators only: change branding and choose which apps may connect                         |
| `admin.access`                                                                                              | Administrators only: make people administrators, change permissions, and create recovery links |

An app that asks for nothing specific gets `mail.read` and `offline_access`.
Scopes your role doesn't cover are shown as unavailable and left out. Modules
can add scopes of their own.

## Connected apps

**Settings → Connected apps** lists the AI agents and mail apps you approved,
what each may do, and when it was last used. Disconnecting one revokes its
access at once.

Administrators see every connected app in the workspace under
**Administration → Connected apps**, with who connected it and which scopes it
has. From there they can:

- disconnect an app for one person,
- turn an app off for everyone, or
- stop new apps from connecting at all.
