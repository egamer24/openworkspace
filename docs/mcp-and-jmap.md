# MCP and JMAP

AI agents connect over [MCP](https://modelcontextprotocol.io), and mail apps
over [JMAP](https://jmap.io). Both sign in through the browser, and you approve
what each one may do. There are no personal access tokens.

An app acts as you and can never do more than you can. If you lose access to a
mailbox, the app loses it too.

## Connect an MCP client

1. Add this server URL to your AI client, such as Claude or ChatGPT:

   ```text
   https://mail.example.com/mcp
   ```

2. The client opens a browser. Sign in and approve the access it asks for.

**Settings → MCP** shows ready-made setups for common clients. Browser-based
clients such as MCP Inspector can connect too.

Agents can read, send, reply to and organize mail, including attachments. With
an `admin.*` scope, they can also use the administration tools your own
permissions allow.

## Connect a JMAP mail client

Add this session URL to your mail app. It's also under **Settings → Mail
apps**.

```text
https://mail.example.com/.well-known/jmap
```

Apps that ask only for your address find the workspace at
`https://<your mail domain>/.well-known/jmap`. The deploy routes only this
path of each domain to the workspace and leaves any site there as it is. It
works when the domain is proxied by Cloudflare and isn't another Worker's
custom domain.

Each mailbox you can open shows up as a separate account in the app.

Only JMAP apps that sign in through the browser can connect. Apps that use IMAP
and SMTP with a password, such as Apple Mail, Outlook or Gmail, can't.

### Apps that work

| App                                                                    | Platforms                                    | How to add the account                                                                                                                     |
| ---------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| [Allodia Mail & Calendar](https://github.com/allodia-eu/mail-calendar) | macOS, Windows, Linux, iPhone, iPad, Android | Add a JMAP account with the server `https://mail.example.com`, then sign in. Shared mailboxes can be switched on as accounts of their own. |
| [Sterna Mail](https://codeberg.org/emon/sterna-mail)                   | Android                                      | Add your address, open the advanced settings and enter the server `mail.example.com`, then sign in.                                        |
| [Bulwark Webmail](https://github.com/bulwarkmail/webmail)              | Web, hosted by you                           | See below.                                                                                                                                 |

These apps sign in and register themselves; there's nothing to set up in the
workspace. Apps that only take a password or a pasted token, such as aerc,
meli, Ltt.rs, Cypht and Thunderbird, can't connect.

To host Bulwark Webmail for your team:

1. In **Administration → Single sign-on apps**, add an OpenID Connect app with the
   redirect URI `https://<webmail address>/en/auth/callback`, one for each
   language people use, and the scopes `openid`, `email`, `profile`,
   `offline_access`, `mail.read`, `mail.send` and `mail.organize`.
2. Set these in Bulwark's environment:

   ```text
   JMAP_SERVER_URL=https://mail.example.com
   OAUTH_ENABLED=true
   OAUTH_ISSUER_URL=https://mail.example.com
   OAUTH_CLIENT_ID=<the app's client ID>
   OAUTH_CLIENT_SECRET=<the app's client secret>
   OAUTH_SCOPES=openid email profile offline_access mail.read mail.send mail.organize
   ```

JMAP apps can search, read, move, delete and mark mail as read, send mail with
attachments, import messages (`Email/import`), and get push updates. Some
things work differently from other servers:

- Moving a message moves its whole conversation.
- Folders work like labels inside the Inbox, as in the web app.
- Read/unread is the only flag that's stored.
- `Email/import` needs `mail.organize` and works only in your own mailboxes.
  A message imported before is `alreadyExists`.
- Drafts are the same ones the web app lists. Apps can't edit a draft in
  place; they replace it with a new one.
- An app away for more than the mailbox's last 100,000 changes resyncs fully.

## Connected apps

**Settings → Connected apps** lists the AI agents and mail apps you approved,
what each may do, and when it was last used. Disconnecting one revokes its
access at once.

Administrators see every connected app under **Administration → Connected
apps**, with who connected it and its scopes. From there they can:

- disconnect an app for one person,
- turn an app off for everyone, or
- stop new apps from connecting at all.

## Scopes

An app gets only the scopes it asks for and you approve, and only as far as
your role allows. On the consent screen you can uncheck any scope; `admin.*`
scopes start unchecked. Most apps ask for every scope, so you choose there.
Next time, it shows your earlier answers.

| Scope                                                                                                       | Lets the app                                                                                   |
| ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `mail.read`                                                                                                 | Read mail in the mailboxes you can open                                                        |
| `mail.send`                                                                                                 | Send, reply and forward from the mailboxes you can send from                                   |
| `mail.organize`                                                                                             | Mark as read, move, report spam, import mail, and manage folders and blocked senders           |
| `people.read`                                                                                               | See people, teams and mailboxes, if you manage something                                       |
| `admin.people`, `admin.teams`, `admin.apps`, `admin.webhooks`, `admin.blocked_senders`, `admin.import_mail` | Use the matching permission, if you hold it                                                    |
| `admin.workspace`                                                                                           | Administrators only: change branding and choose which apps may connect                         |
| `admin.access`                                                                                              | Administrators only: make people administrators, change permissions, and create recovery links |

- An app that asks for nothing specific gets `mail.read` and `offline_access`.
- Apps may also ask for `openid`, `profile` and `email` to learn whose
  workspace they reached.
- Scopes your role doesn't cover are shown as unavailable and left out. The
  app gets the rest.
- Modules can add scopes of their own.

## Events

An agent can wait for things to happen instead of asking, with the MCP
[Events](https://modelcontextprotocol.io/extensions/events/overview)
extension. The client must support protocol revision 2026-07-28.

| Event                                                   | Who gets it                                  |
| ------------------------------------------------------- | -------------------------------------------- |
| `email.received`, `email.sent`                          | `mail.read`, for the mailboxes you can open  |
| `user.joined`, `user.updated`, `user.deleted`           | `people.read`, if you manage people          |
| `mailbox.created`, `mailbox.updated`, `mailbox.deleted` | `people.read`, if you manage people or teams |

An event holds only the basics, such as a message's sender and subject. The
agent reads the rest with tools.

- `email.received` skips Spam unless the subscription sets `includeSpam`. You
  can narrow it to `mailboxes` and a sender (`from`, an address or a domain).
- Delivery can be polling, a stream (push), or a webhook the client registers.
- Events are kept for a week. A client away for less resumes from its cursor
  without missing any.
- A webhook subscription lasts up to a day unless refreshed. Its URL must
  answer the verification challenge first. One person can hold 20.
- Losing access ends a subscription. A stream also ends when its access token
  expires or is revoked; the client reconnects with a new one.
