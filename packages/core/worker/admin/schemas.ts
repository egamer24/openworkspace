import { z } from "zod";

import { oidcClientTypes } from "../../shared/oidc";
import { samlNameIdFormats } from "../../shared/saml";
import {
  acsUrlSchema,
  isValidXmlCharacters,
  originSchema,
  oidcRedirectUriSchema,
  samlEntityIdSchema,
  serverCallbackUrlSchema,
  XML_CHARACTERS_ERROR,
} from "../../shared/sso-fields";
import { emailSchema, userNameSchema } from "../auth/schemas";
import { allTeamPermissionIds, workspacePermissions } from "../modules";
import { isKnownScope } from "../oidc/scopes";

export const createInvitationSchema = z.object({
  name: userNameSchema,
  email: emailSchema,
});

export const updateUserSchema = z
  .object({
    name: userNameSchema.optional(),
    status: z.enum(["active", "disabled"]).optional(),
    role: z.enum(["admin", "member"]).optional(),
    /** What a member may manage; ignored for administrators, who manage everything. */
    permissions: z
      .array(
        z
          .string()
          .refine(
            (id) =>
              workspacePermissions().some((permission) => permission.id === id),
            "Unknown permission"
          )
      )
      .max(100)
      .transform((values) => [...new Set(values)])
      .optional(),
  })
  .refine(
    (input) =>
      input.name !== undefined ||
      input.status !== undefined ||
      input.role !== undefined ||
      input.permissions !== undefined,
    "Provide at least one user change"
  );

const uniqueStrings = <T extends z.ZodType<string>>(schema: T, max = 20) =>
  z
    .array(schema)
    .max(max)
    .refine(
      (values) => new Set(values).size === values.length,
      "Values must be unique"
    );

/**
 * Teams whose members may sign in (the Everyone team admits everyone), each
 * with what the app receives for it in groups instead of its handle.
 */
export const accessTeamsSchema = z
  .array(
    z.object({
      teamId: z.string().min(1),
      sentAs: z
        .string()
        .trim()
        .min(1)
        .max(256)
        .refine(isValidXmlCharacters, "Use printable characters")
        .nullable()
        .default(null),
    })
  )
  .max(100)
  .refine(
    (teams) => new Set(teams.map((team) => team.teamId)).size === teams.length,
    "A team may only be listed once"
  );

const oidcClientSchema = z.object({
  name: z.string().trim().min(2).max(80),
  clientType: z.enum(oidcClientTypes),
  accessTeams: accessTeamsSchema,
  redirectUris: uniqueStrings(oidcRedirectUriSchema).min(1),
  postLogoutRedirectUris: uniqueStrings(oidcRedirectUriSchema),
  allowedOrigins: uniqueStrings(originSchema),
  /** Identity scopes, and workspace scopes (mail, people, administration) for administrators to allow. */
  allowedScopes: uniqueStrings(
    z.string().refine(isKnownScope, "Unknown scope"),
    64
  ).refine(
    (scopes) => scopes.includes("openid"),
    "The openid scope is required"
  ),
  trusted: z.boolean(),
  enabled: z.boolean(),
  backchannelLogoutUri: serverCallbackUrlSchema.nullable(),
  /** Only confidential clients may skip PKCE; public clients always use it. */
  requirePkce: z.boolean(),
});

export const createOidcClientSchema = oidcClientSchema.extend({
  backchannelLogoutUri:
    oidcClientSchema.shape.backchannelLogoutUri.default(null),
  requirePkce: oidcClientSchema.shape.requirePkce.default(true),
});

export const updateOidcClientSchema = oidcClientSchema.partial();

const optionalAttributeName = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine(isValidXmlCharacters, XML_CHARACTERS_ERROR)
  .nullable();

const samlApplicationSchema = z.object({
  name: z.string().trim().min(2).max(80),
  entityId: samlEntityIdSchema,
  acsUrl: acsUrlSchema,
  nameIdFormat: z.enum(samlNameIdFormats),
  accessTeams: accessTeamsSchema,
  emailAttributeName: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .refine(isValidXmlCharacters, XML_CHARACTERS_ERROR),
  nameAttributeName: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .refine(isValidXmlCharacters, XML_CHARACTERS_ERROR),
  groupsAttributeName: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .refine(isValidXmlCharacters, XML_CHARACTERS_ERROR)
    .nullable(),
  firstNameAttributeName: optionalAttributeName,
  lastNameAttributeName: optionalAttributeName,
  signResponse: z.boolean(),
  requireSignedAuthnRequests: z.boolean(),
  spSigningCertificate: z.string().trim().max(32_768).nullable(),
  allowIdpInitiated: z.boolean(),
  enabled: z.boolean(),
});

export const createSamlApplicationSchema = samlApplicationSchema.extend({
  firstNameAttributeName: optionalAttributeName.default(null),
  lastNameAttributeName: optionalAttributeName.default(null),
});

export const updateSamlApplicationSchema = samlApplicationSchema.partial();

/** A handle released to SSO applications, such as engineering. */
const slugSchema = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);

/** Teams to put a person on and take them off, besides Everyone. */
export const personTeamsChangeSchema = z
  .object({
    add: uniqueStrings(z.string().min(1), 500),
    remove: uniqueStrings(z.string().min(1), 500),
  })
  .refine(
    (input) => !input.add.some((teamId) => input.remove.includes(teamId)),
    "A team can't be both added and removed"
  );

const teamNameSchema = z.string().trim().min(2).max(80);
const teamDescriptionSchema = z.string().trim().max(240).nullable();

/**
 * People on a team, each with the team permissions they hold: every one
 * when left out, as a new member gets them.
 */
const teamMembersSchema = z
  .array(
    z.object({
      userId: z.string().min(1),
      permissions: uniqueStrings(
        z
          .string()
          .refine(
            (id) => allTeamPermissionIds().includes(id),
            "Unknown team permission"
          ),
        50
      )
        .optional()
        .transform((ids) => ids ?? allTeamPermissionIds()),
    })
  )
  .max(500)
  .refine(
    (members) =>
      new Set(members.map((member) => member.userId)).size === members.length,
    "A person may only be added once"
  );

export const teamInputSchema = z.object({
  name: teamNameSchema,
  slug: slugSchema,
  description: teamDescriptionSchema,
  /** Everyone active in the workspace belongs; members are then ignored. */
  everyone: z.boolean().default(false),
  members: teamMembersSchema,
});

/**
 * A change to a team: only the fields given change, and of its members
 * only the people named, so a change someone else made meanwhile (a person
 * added from their own page) stays.
 */
export const teamUpdateSchema = z
  .object({
    name: teamNameSchema.optional(),
    slug: slugSchema.optional(),
    description: teamDescriptionSchema.optional(),
    /** Everyone active in the workspace belongs; members are then ignored. */
    everyone: z.boolean().optional(),
    members: z
      .object({
        /** People added, or whose send rights change. */
        added: teamMembersSchema.default([]),
        /** People taken off the team. */
        removed: uniqueStrings(z.string().min(1), 500).default([]),
      })
      .refine(
        ({ added, removed }) =>
          !added.some((member) => removed.includes(member.userId)),
        "A person is either added or removed"
      )
      .optional(),
  })
  .refine(
    (input) => Object.values(input).some((value) => value !== undefined),
    "Provide at least one team change"
  );
