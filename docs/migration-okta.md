# Migrate from Okta

Import people, groups and apps. See [Migration](migration.md) for the cutover
steps.

1. Create an
   [API token](https://developer.okta.com/docs/guides/create-an-api-token/main/)
   as an administrator who can read users, groups and apps.
2. Run the import. Enter the token when the command asks, or set
   `OKTA_API_TOKEN`.

```sh
bunx @open-workspace/create import idp okta --org https://acme.okta.com \
  --workspace https://workspace.acme.com --dry-run
```

What carries over:

- Active users, groups and memberships.
- OIDC apps, with their client type, redirect URIs and post-logout redirect
  URIs; browser apps get origins from their redirect URIs, which the dry run
  lists.
- SAML apps with one audience and one ACS URL. Okta doesn't return the
  endpoints of some catalog apps. For those, see
  [SAML apps](migration-other.md#saml-apps).
