import { z } from "zod";

const id = z.string().min(1).max(100);
const name = z.string().min(1).max(500);
const strings = z.array(z.string().max(2000)).max(100);

const accessTeams = z.array(
  z.object({ teamId: id, sentAs: z.string().nullable() })
);

/** core.json as `import backup` sends it back. */
export const coreBackupSchema = z.object({
  version: z.literal(5),
  people: z.array(
    z.object({
      id,
      name,
      /** What they signed in as. */
      email: z.string().min(3).max(320),
      role: z.enum(["admin", "member"]),
      status: z.enum(["invited", "active", "disabled"]),
      permissions: strings,
    })
  ),
  teams: z.array(
    z.object({
      id,
      name,
      slug: name,
      description: z.string().max(2000).nullable(),
      everyone: z.boolean(),
      members: z.array(z.object({ userId: id, permissions: strings })),
    })
  ),
  /** Each module's part (`ModuleBackup.workspace`), by its name: mail's addresses, say. */
  modules: z.record(z.string(), z.json()),
  ssoApps: z.object({
    oidc: z.array(
      z.object({
        id,
        name,
        clientType: z.enum(["public", "confidential"]),
        redirectUris: strings,
        postLogoutRedirectUris: strings,
        backchannelLogoutUri: z.string().max(2000).nullable(),
        allowedOrigins: strings,
        allowedScopes: strings,
        trusted: z.boolean(),
        enabled: z.boolean(),
        requirePkce: z.boolean(),
        accessTeams,
      })
    ),
    saml: z.array(
      z.object({
        id,
        name,
        entityId: z.string().min(1).max(2000),
        acsUrl: z.string().min(1).max(2000),
        nameIdFormat: z.enum(["email", "persistent"]),
        emailAttributeName: name,
        nameAttributeName: name,
        groupsAttributeName: name.nullable(),
        signResponse: z.boolean(),
        requireSignedAuthnRequests: z.boolean(),
        spSigningCertificate: z.string().max(20_000).nullable(),
        allowIdpInitiated: z.boolean(),
        firstNameAttributeName: name.nullable(),
        lastNameAttributeName: name.nullable(),
        enabled: z.boolean(),
        accessTeams,
      })
    ),
  }),
  webhooks: z.array(
    z.object({
      id,
      name,
      url: z.string().min(1).max(2000),
      events: strings,
      resourceIds: strings,
    })
  ),
  branding: z.object({
    name: z.string().max(200).nullable(),
    logo: z.string().max(2_000_000).nullable(),
  }),
});

export type CoreBackup = z.infer<typeof coreBackupSchema>;
