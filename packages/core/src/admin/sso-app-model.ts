import { z } from "zod";

import { isOidcScopeName } from "../../shared/oidc";
import type { IdentityScope, OidcScope } from "../../shared/oidc";
import { samlNameIdFormats } from "../../shared/saml";
import type { SamlNameIdFormat } from "../../shared/saml";
import {
  oidcClientDefaults,
  pkceRequired,
  samlAppDefaults,
} from "../../shared/sso-defaults";
import {
  isAllowedOidcClientRedirectUri,
  isAllowedOidcRedirectUri,
} from "../../shared/sso-fields";
import type {
  AdminOidcClient,
  AdminSamlApplication,
  AdminSamlApplicationDetails,
} from "./types";

/** The OIDC app as the admin edits it; redirect URLs stay text until saved. */
/** A team that may sign in, and what the app receives for it ("" for its handle). */
export type AccessTeamInput = { teamId: string; sentAs: string };

export type OidcAppInput = {
  name: string;
  clientType: "public" | "confidential";
  /** Teams whose members may sign in; the Everyone team admits everyone. */
  accessTeams: AccessTeamInput[];
  redirectUri: string;
  extraRedirectUris: string;
  postLogoutRedirectUris: string;
  allowedOrigins: string;
  allowedScopes: OidcScope[];
  trusted: boolean;
  enabled: boolean;
  requirePkce: boolean;
  backchannelLogoutUri: string;
};

export type SamlAppInput = {
  name: string;
  entityId: string;
  acsUrl: string;
  nameIdFormat: SamlNameIdFormat;
  accessTeams: AccessTeamInput[];
  emailAttributeName: string;
  nameAttributeName: string;
  groupsAttributeName: string;
  firstNameAttributeName: string;
  lastNameAttributeName: string;
  signResponse: boolean;
  requireSignedAuthnRequests: boolean;
  spSigningCertificate: string;
  allowIdpInitiated: boolean;
  enabled: boolean;
};

export const identityScopeDescriptions: Record<IdentityScope, string> = {
  openid: "Sign in. Always on.",
  profile: "Name and profile picture",
  email: "Email address",
  groups: "The value set next to each of the person's teams below",
  offline_access: "Stay signed in",
};

export const simpleSamlAttributes = {
  emailAttributeName: samlAppDefaults.emailAttributeName,
  nameAttributeName: samlAppDefaults.nameAttributeName,
  groupsAttributeName: "groups",
  firstNameAttributeName: "",
  lastNameAttributeName: "",
};

/** The claim URIs Microsoft Entra ID and ADFS send, which some apps expect. */
export const microsoftSamlAttributes = {
  emailAttributeName:
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
  nameAttributeName:
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name",
  groupsAttributeName: "http://schemas.xmlsoap.org/claims/Group",
  firstNameAttributeName:
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname",
  lastNameAttributeName:
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname",
};

export function newOidcApp() {
  return {
    name: "",
    clientType: oidcClientDefaults.clientType,
    accessTeams: [],
    redirectUri: "",
    extraRedirectUris: "",
    postLogoutRedirectUris: "",
    allowedOrigins: "",
    allowedScopes: [...oidcClientDefaults.scopes],
    trusted: oidcClientDefaults.trusted,
    enabled: true,
    requirePkce: oidcClientDefaults.requirePkce,
    backchannelLogoutUri: "",
  };
}

export function newSamlApp() {
  return {
    name: "",
    entityId: "",
    acsUrl: "",
    nameIdFormat: samlAppDefaults.nameIdFormat,
    accessTeams: [],
    ...simpleSamlAttributes,
    // Teams are sent only when the admin turns it on.
    groupsAttributeName: "",
    signResponse: samlAppDefaults.signResponse,
    requireSignedAuthnRequests: false,
    spSigningCertificate: "",
    allowIdpInitiated: samlAppDefaults.allowIdpInitiated,
    enabled: true,
  };
}

export function oidcAppFromClient(client: AdminOidcClient) {
  return {
    name: client.name,
    clientType: client.clientType,
    accessTeams: accessTeamInputs(client.accessTeams),
    redirectUri: client.redirectUris[0] ?? "",
    extraRedirectUris: client.redirectUris.slice(1).join("\n"),
    postLogoutRedirectUris: client.postLogoutRedirectUris.join("\n"),
    allowedOrigins: client.allowedOrigins.join("\n"),
    allowedScopes: client.allowedScopes.filter(isOidcScopeName),
    trusted: client.trusted,
    enabled: client.enabled,
    requirePkce: client.requirePkce,
    backchannelLogoutUri: client.backchannelLogoutUri ?? "",
  };
}

export function samlAppFromApplication(
  application: AdminSamlApplicationDetails
) {
  return {
    name: application.name,
    entityId: application.entityId,
    acsUrl: application.acsUrl,
    nameIdFormat: application.nameIdFormat,
    accessTeams: accessTeamInputs(application.accessTeams),
    emailAttributeName: application.emailAttributeName,
    nameAttributeName: application.nameAttributeName,
    groupsAttributeName: application.groupsAttributeName ?? "",
    firstNameAttributeName: application.firstNameAttributeName ?? "",
    lastNameAttributeName: application.lastNameAttributeName ?? "",
    signResponse: application.signResponse,
    requireSignedAuthnRequests: application.requireSignedAuthnRequests,
    spSigningCertificate: application.spSigningCertificate ?? "",
    allowIdpInitiated: application.allowIdpInitiated,
    enabled: application.enabled,
  };
}

function accessTeamInputs(teams: { teamId: string; sentAs: string | null }[]) {
  return teams.map((team) => ({
    teamId: team.teamId,
    sentAs: team.sentAs ?? "",
  }));
}

function accessTeamsPayload(teams: AccessTeamInput[]) {
  return teams.map((team) => ({
    teamId: team.teamId,
    sentAs: team.sentAs.trim() || null,
  }));
}

export function lines(value: string) {
  return [
    ...new Set(
      value
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean)
    ),
  ];
}

function isHttpsUrl(value: string) {
  try {
    const url = new URL(value);

    return (
      url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    );
  } catch {
    return false;
  }
}

export function oidcPayload(input: OidcAppInput) {
  return {
    name: input.name.trim(),
    clientType: input.clientType,
    accessTeams: accessTeamsPayload(input.accessTeams),
    redirectUris: lines(
      [input.redirectUri, input.extraRedirectUris].join("\n")
    ),
    postLogoutRedirectUris: lines(input.postLogoutRedirectUris),
    allowedOrigins: lines(input.allowedOrigins),
    allowedScopes: input.allowedScopes,
    trusted: input.trusted,
    enabled: input.enabled,
    requirePkce: pkceRequired(input),
    backchannelLogoutUri: input.backchannelLogoutUri.trim() || null,
  };
}

export function samlPayload(input: SamlAppInput) {
  const optional = (value: string) => value.trim() || null;

  return {
    name: input.name.trim(),
    entityId: input.entityId.trim(),
    acsUrl: input.acsUrl.trim(),
    nameIdFormat: input.nameIdFormat,
    accessTeams: accessTeamsPayload(input.accessTeams),
    emailAttributeName: input.emailAttributeName.trim(),
    nameAttributeName: input.nameAttributeName.trim(),
    groupsAttributeName: optional(input.groupsAttributeName),
    firstNameAttributeName: optional(input.firstNameAttributeName),
    lastNameAttributeName: optional(input.lastNameAttributeName),
    signResponse: input.signResponse,
    requireSignedAuthnRequests: input.requireSignedAuthnRequests,
    spSigningCertificate: optional(input.spSigningCertificate),
    allowIdpInitiated: input.allowIdpInitiated,
    enabled: input.enabled,
  };
}

/** A check of the form: when `fails`, the words the Save button shows. */
type Check<T> = { fails: (input: T) => boolean; path: string; message: string };

/**
 * The app as its form holds it, checked: each problem in words the Save
 * button can show, under the field it is about.
 */
function appFormSchema<T>(fields: z.ZodType<T, T>, checks: Check<T>[]) {
  return fields.superRefine((input, context) => {
    for (const check of checks) {
      if (check.fails(input)) {
        context.addIssue({
          code: "custom",
          path: [check.path],
          message: check.message,
        });
      }
    }
  });
}

const accessTeamsField = z.array(
  z.object({ teamId: z.string(), sentAs: z.string() })
);

export const oidcSettingsSchema = appFormSchema<OidcAppInput>(
  z.object({
    name: z.string(),
    clientType: z.enum(["public", "confidential"]),
    accessTeams: accessTeamsField,
    redirectUri: z.string(),
    extraRedirectUris: z.string(),
    postLogoutRedirectUris: z.string(),
    allowedOrigins: z.string(),
    allowedScopes: z.array(
      z.custom<OidcScope>((value) => isOidcScopeName(String(value)))
    ),
    trusted: z.boolean(),
    enabled: z.boolean(),
    requirePkce: z.boolean(),
    backchannelLogoutUri: z.string(),
  }),
  [
    {
      fails: (input) => input.name.trim().length < 2,
      path: "name",
      message: "Give the app a name",
    },
    {
      fails: (input) => !input.redirectUri.trim(),
      path: "redirectUri",
      message: "Add the app's redirect URL",
    },
    {
      fails: (input) =>
        lines(
          [
            input.redirectUri,
            input.extraRedirectUris,
            input.postLogoutRedirectUris,
          ].join("\n")
        ).some((uri) => !isAllowedOidcClientRedirectUri(uri)),
      path: "extraRedirectUris",
      message:
        "Redirect URLs must start with https:// (or be the app's own scheme, like myapp://callback) and have no #",
    },
    {
      fails: (input) =>
        Boolean(input.backchannelLogoutUri.trim()) &&
        !input.backchannelLogoutUri.trim().startsWith("https://"),
      path: "backchannelLogoutUri",
      message: "The sign-out notification URL must start with https://",
    },
  ]
);

export const samlSettingsSchema = appFormSchema<SamlAppInput>(
  z.object({
    name: z.string(),
    entityId: z.string(),
    acsUrl: z.string(),
    nameIdFormat: z.enum(samlNameIdFormats),
    accessTeams: accessTeamsField,
    emailAttributeName: z.string(),
    nameAttributeName: z.string(),
    groupsAttributeName: z.string(),
    firstNameAttributeName: z.string(),
    lastNameAttributeName: z.string(),
    signResponse: z.boolean(),
    requireSignedAuthnRequests: z.boolean(),
    spSigningCertificate: z.string(),
    allowIdpInitiated: z.boolean(),
    enabled: z.boolean(),
  }),
  [
    {
      fails: (input) => input.name.trim().length < 2,
      path: "name",
      message: "Give the app a name",
    },
    {
      fails: (input) => !input.entityId.trim(),
      path: "entityId",
      message: "Add the app's entity ID",
    },
    {
      fails: (input) => /\s/u.test(input.entityId.trim()),
      path: "entityId",
      message: "The entity ID cannot contain spaces",
    },
    {
      fails: (input) => !input.acsUrl.trim(),
      path: "acsUrl",
      message: "Add the app's sign-in reply (ACS) URL",
    },
    {
      fails: (input) =>
        Boolean(input.acsUrl.trim()) && !isHttpsUrl(input.acsUrl.trim()),
      path: "acsUrl",
      message: "The ACS URL must start with https://",
    },
    {
      fails: (input) =>
        !input.emailAttributeName.trim() || !input.nameAttributeName.trim(),
      path: "emailAttributeName",
      message: "Name the email and name attributes under Advanced",
    },
    {
      fails: (input) =>
        input.requireSignedAuthnRequests && !input.spSigningCertificate.trim(),
      path: "spSigningCertificate",
      message:
        "Paste the app's signing certificate, or stop requiring signed requests",
    },
  ]
);

const accessRequired = {
  path: ["accessTeams"],
  message: "Choose who may sign in",
};

export const oidcAppSchema = oidcSettingsSchema.refine(
  (input) => input.accessTeams.length > 0,
  accessRequired
);

export const samlAppSchema = samlSettingsSchema.refine(
  (input) => input.accessTeams.length > 0,
  accessRequired
);

/** Why the app's form cannot be saved yet, in words the Save button can show. */
export function saveProblems<T>(schema: z.ZodType<T, T>, input: T) {
  return (
    schema.safeParse(input).error?.issues.map((issue) => issue.message) ?? []
  );
}

type TestSignIn = {
  url: string;
  /** What happens, in one sentence under the button. */
  hint: string;
};

/**
 * Trying sign-in from here: an IdP-initiated SAML launch signs straight in;
 * otherwise open the app, since only the app can start the flow.
 */
export function testSignIn(input: {
  /** OIDC redirect URLs, or the ACS URL for SAML. */
  appUrls: readonly string[];
  launchUrl?: string | null;
  allowIdpInitiated?: boolean;
}) {
  if (input.launchUrl && input.allowIdpInitiated) {
    return {
      url: input.launchUrl,
      hint: "Signs you in to the app straight from here, as yourself.",
    } satisfies TestSignIn;
  }

  const webUrl = input.appUrls.find(isAllowedOidcRedirectUri);

  if (!webUrl) return null;

  return {
    url: new URL(webUrl).origin,
    hint: "Opens the app. Choose its single sign-on option; you should come back signed in.",
  } satisfies TestSignIn;
}

export type SsoAppRow =
  | { protocol: "oidc"; app: AdminOidcClient }
  | { protocol: "saml"; app: AdminSamlApplication };
