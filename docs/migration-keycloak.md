# Migrate from Keycloak

Bring over a realm's people, groups and clients. See [Migration](migration.md)
for the cutover steps.

Export the realm with its users from the server. The Admin Console's partial
export leaves users out. See Keycloak's
[import and export](https://www.keycloak.org/server/importExport) guide, and
keep the file private.

```sh
bin/kc.sh export --realm acme --file /tmp/acme-realm.json
bunx @open-workspace/create import idp keycloak --file /tmp/acme-realm.json \
  --workspace https://workspace.acme.com --dry-run
```

What carries over:

- Users, groups and memberships.
- OIDC and SAML clients with concrete endpoints. Keycloak's built-in clients
  and wildcard redirect URIs are skipped.
- OIDC browser origins from `webOrigins`; a `+` entry adds the origins of the
  redirect URIs. The dry run flags wildcards.

Protocol mappers and signing policies don't carry over; set them on each app.

For SAML clients, check the NameID format the dry run shows. With
`persistent`, the workspace issues new identifiers, and with none set it sends
the email where Keycloak sent the username. Check how the app matches existing
accounts before you enable it.
