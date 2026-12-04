# Migrate from Microsoft 365

Import people, groups and apps from Entra ID, and mail over IMAP. See
[Migration](migration.md) for the cutover steps.

## People, teams and apps

1. In the Entra admin center, register a single-tenant app. Under
   **Authentication**, turn on **Allow public client flows**.
2. Grant admin consent for these delegated Microsoft Graph permissions:
   `User.Read.All`, `GroupMember.Read.All`, `Member.Read.Hidden` and
   `Application.Read.All`.
3. On the registration's **Overview**, copy the directory (tenant) ID and the
   application (client) ID.
4. Run the import:

```sh
bunx @open-workspace/create import idp entra --tenant "$TENANT_ID" --client-id "$CLIENT_ID" \
  --workspace https://workspace.acme.com --dry-run
```

The command shows Microsoft's
[device sign-in](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-device-code)
instructions. Sign in as an administrator who can read the directory.

What carries over:

- Members, their aliases, groups and memberships. Guests are skipped.
- Microsoft 365 groups keep whether they accept mail from outside. Other
  mail-enabled groups accept mail only from the workspace. Exchange moderation
  and per-sender restrictions don't carry over.
- OIDC app registrations. Single-page apps keep the browser origins of their
  redirect URLs. Apps that are both public and confidential are skipped.
- SAML enterprise apps with one identifier and one reply URL. For other SAML
  apps, see [SAML apps](migration-other.md#saml-apps).

## Mail

Microsoft 365 needs an OAuth access token over IMAP, which you get yourself.

```sh
bunx @open-workspace/create import imap \
  --host outlook.office365.com --user ada@acme.com --access-token "$TOKEN" \
  --workspace https://workspace.acme.com --into ada@acme.com
```

See [IMAP](migration-other.md#imap) for how folders map and how to import many
accounts.
