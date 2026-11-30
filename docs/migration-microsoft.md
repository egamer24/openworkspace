# Migrate from Microsoft 365

Bring over people, groups and apps from Entra ID, and mail over IMAP. See
[Migration](migration.md) for the cutover steps.

## People, teams and apps

In the Entra admin center:

1. Register a single-tenant app and turn on **Allow public client flows** under
   **Authentication**.
2. Grant admin consent for the delegated Microsoft Graph permissions
   `User.Read.All`, `GroupMember.Read.All`, `Member.Read.Hidden` and
   `Application.Read.All`.
3. Copy the directory (tenant) ID and application (client) ID from the
   registration's **Overview**.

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
- The tenant's OIDC app registrations, with the browser origins of their
  single-page app redirect URLs. Apps that are both public and confidential
  are skipped.
- SAML enterprise apps with one identifier and reply URL. For the others,
  import the app's metadata with `import idp saml` (see
  [Other sources](migration-other.md#saml-apps)).

## Mail

Microsoft 365 needs an OAuth access token over IMAP, which you get yourself:

```sh
bunx @open-workspace/create import imap \
  --host outlook.office365.com --user ada@acme.com --access-token "$TOKEN" \
  --workspace https://workspace.acme.com --into ada@acme.com
```

See [Mail over IMAP](migration-other.md#imap) for how folders map and how to
import many accounts.
