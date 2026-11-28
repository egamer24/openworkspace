# @open-workspace/create

Creates and deploys an [OpenWorkspace](https://openworkspace.dev) in one run.

```sh
bun create @open-workspace
```

It signs you in to Cloudflare, lets you pick the account, the mail domains and
the hostname from your zones, writes the project, starts a git repository and
deploys. It prints the first sign-in steps and offers migration commands for
the source you choose.
`--help` lists the flags for scripted runs.

## Adding a module

```sh
bunx @open-workspace/create module time-off
```

Writes a module skeleton to `modules/time-off/` in a deployment's directory and
adds it to `alchemy.run.ts`.

## Importing people, teams, SSO apps and mail

```sh
bunx @open-workspace/create import idp keycloak --file realm.json --workspace https://workspace.acme.com --dry-run
bunx @open-workspace/create import mbox ~/Takeout/Mail --workspace https://workspace.acme.com --into ada@acme.com
```

Import directories from Microsoft Entra ID, Okta, Keycloak, Google Workspace
or CSV. Supported OIDC and SAML apps are created disabled for administrator
review. Google SAML apps can be imported individually with service provider
metadata. Mail imports support mbox, Google Takeout and IMAP.

## Documentation

- [Deploying](https://openworkspace.dev/docs/deploy)
- [Writing a module](https://openworkspace.dev/docs/modules)
- [Migration](https://openworkspace.dev/docs/migration)
