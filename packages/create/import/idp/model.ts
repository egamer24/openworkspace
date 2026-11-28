import type {
  Directory,
  DirectoryGroup,
  DirectoryUser,
} from "../directory/plan.ts";

export type ImportedApp = {
  name: string;
} & (
  | {
      kind: "oidc";
      sourceId: string;
      redirectUris: string[];
      publicClient: boolean;
      logoutUris?: string[];
      backchannelLogoutUri?: string;
      allowedOrigins?: string[];
    }
  | {
      kind: "saml";
      entityId: string;
      acsUrl: string;
      nameIdFormat?: "email" | "persistent";
      nameIdWarning?: string;
      requireSignedAuthnRequests?: boolean;
      spSigningCertificate?: string | null;
    }
);

/** The workspace permits HTTPS browser origins and local HTTP development servers. */
export function browserOrigin(value: string) {
  const url = URL.parse(value);

  if (!url || url.username || url.password || url.hostname.includes("*")) {
    return null;
  }

  if (url.protocol === "https:") return url.origin;

  return url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    ? url.origin
    : null;
}

/** Browser apps exchange the authorization code from an origin of their redirect URLs. */
export function browserOrigins(redirectUris: string[]) {
  return [...new Set(redirectUris.flatMap((uri) => browserOrigin(uri) ?? []))];
}

export type IdentityExport = {
  directory: Directory;
  apps: ImportedApp[];
  skipped: string[];
};

export function emptyExport() {
  const result: IdentityExport = {
    directory: { users: [], groups: [] },
    apps: [],
    skipped: [],
  };

  return result;
}

export function person(
  email: string,
  name: string,
  suspended = false,
  aliases: string[] = []
) {
  return {
    email,
    name,
    suspended,
    aliases,
    isAdmin: false,
  } satisfies DirectoryUser;
}

/** A group without mail uses its source key for nested membership. */
export function team(
  sourceId: string,
  name: string,
  email = "",
  aliases: string[] = []
) {
  const hash = new Bun.CryptoHasher("sha256")
    .update(sourceId)
    .digest("hex")
    .slice(0, 20);

  const group: DirectoryGroup = {
    sourceId,
    key: email || `idp-${hash}`,
    email,
    name,
    aliases,
    members: [],
    description: null,
    sharedInbox: false,
    membersCanSend: null,
    posting: null,
  };

  return group;
}
