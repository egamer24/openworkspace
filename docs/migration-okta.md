# Migrate from Okta

Bring over people, groups and apps. See [Migration](migration.md) for the
cutover steps.

Create an [API token](https://developer.okta.com/docs/guides/create-an-api-token/main/)
as an administrator who can read users, groups and apps. Enter it when the
command asks, or set `OKTA_API_TOKEN`.

```sh
bunx @open-workspace/create import idp okta --org https://acme.okta.com \
  --workspace https://workspace.acme.com --dry-run
```

What carries over:

- Active users, groups and memberships.
- OIDC apps with their client type, redirect URIs and post-logout redirect
  URIs. Browser apps get origins from their redirect URIs; the dry run lists
  them.
- SAML apps with one audience and ACS URL. For catalog apps whose endpoints
  Okta doesn't return, import the app's metadata with `import idp saml` (see
  [Other sources](migration-other.md#saml-apps)).
