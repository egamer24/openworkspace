import { z } from "zod";

import {
  listPostingPolicies,
  mailboxDeliveries,
  MAX_FORWARD_DESTINATIONS,
} from "./workspace";

const id = z.string().min(1).max(100);
const name = z.string().min(1).max(500);
const strings = z.array(z.string().max(2000)).max(100);

const accessTeams = z.array(
  z.object({ teamId: id, sentAs: z.string().nullable() })
);

/** core.json as `import backup` sends it back. */
export const coreBackupSchema = z.object({
  version: z.literal(4),
  people: z.array(
    z.object({
      id,
      name,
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
      members: z.array(z.object({ userId: id, canSend: z.boolean() })),
    })
  ),
  addresses: z.array(
    z.object({
      id,
      address: z.string().min(3).max(320),
      displayName: name,
      ownerUserId: id.nullable(),
      teamId: id.nullable(),
      delivery: z.enum(mailboxDeliveries),
      aliasOf: id.nullable(),
      forwardTo: z
        .array(z.string().max(320))
        .max(MAX_FORWARD_DESTINATIONS)
        .nullable(),
      catchAll: z.boolean(),
      listPosting: z.enum(listPostingPolicies),
      isPrimary: z.boolean(),
    })
  ),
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
      mailboxIds: strings,
    })
  ),
  branding: z.object({
    name: z.string().max(200).nullable(),
    logo: z.string().max(2_000_000).nullable(),
  }),
});

export type CoreBackup = z.infer<typeof coreBackupSchema>;
