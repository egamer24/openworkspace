import { X509Certificate } from "node:crypto";

import { and, eq, ne } from "drizzle-orm";
import { Hono } from "hono";
import type { ErrorHandler } from "hono";
import { z } from "zod";

import { createDb } from "../db/client";
import { samlApplications } from "../db/schema";
import type { AppEnv } from "../env";
import { apiError } from "../lib/http";
import { createId } from "../lib/ids";
import { zValidator } from "../lib/validator";
import {
  samlChangeStatements,
  savedSamlAppStatements,
} from "../saml/app-statements";
import { samlConfiguration } from "../saml/configuration";
import { SP_METADATA_MAX_BYTES } from "../saml/constants";
import {
  ENTITY_ID_LOCKED_MESSAGE,
  entityIdLocked,
  lockedEntityId,
} from "../saml/entity-id";
import { SamlError, samlError } from "../saml/errors";
import { samlCertificate } from "../sso/app-checks";
import { changesAccess } from "./access-changes";
import { hasKnownTeamIds } from "./records";
import {
  createSamlApplicationSchema,
  updateSamlApplicationSchema,
} from "./schemas";

async function validateReferences(
  db: ReturnType<typeof createDb>,
  input: { accessTeams: { teamId: string }[] }
) {
  return (await hasKnownTeamIds(
    db,
    input.accessTeams.map((team) => team.teamId)
  ))
    ? null
    : "Unknown team";
}

async function checkRegistration(
  db: ReturnType<typeof createDb>,
  input: z.output<typeof createSamlApplicationSchema>
) {
  const problem = await validateReferences(db, input);

  return problem ? { problem } : samlCertificate(input);
}

const parseMetadataSchema = z.union([
  z.object({ url: z.string().trim().min(1).max(2048) }),
  z.object({ xml: z.string().min(1).max(SP_METADATA_MAX_BYTES) }),
]);

/** The SAML settings' `onError`: a metadata problem the request can fix, else thrown on. */
const samlAdminError: ErrorHandler<AppEnv> = (error, c) => {
  if (error instanceof SamlError && error.status < 500) {
    return apiError(c, 400, "BAD_REQUEST", error.message);
  }

  throw error;
};

export const samlApplicationAdminRoutes = new Hono<AppEnv>()
  /** This identity provider's signing certificate, to upload into an app. */
  .get(
    "/saml-applications/idp-certificate",
    zValidator(
      "query",
      z.object({ format: z.enum(["pem", "cer"]).default("pem") })
    ),
    (c) => {
      let pem: string;

      try {
        pem = samlConfiguration(c.env).certificatePem;
      } catch (error) {
        return apiError(c, 503, "UNAVAILABLE", samlError(error).message);
      }

      const certificate = new X509Certificate(pem);
      const { format } = c.req.valid("query");
      c.header("cache-control", "no-store");
      c.header(
        "content-disposition",
        `attachment; filename="openworkspace-saml.${format}"`
      );

      return format === "pem"
        ? c.body(certificate.toString(), 200, {
            "content-type": "application/x-pem-file",
          })
        : c.body(new Uint8Array(certificate.raw), 200, {
            "content-type": "application/pkix-cert",
          });
    }
  )
  /** Reads a service provider's metadata, from its address or the file itself. */
  .post(
    "/saml-applications/parse-metadata",
    zValidator("json", parseMetadataSchema),
    async (c) => {
      const input = c.req.valid("json");

      // Loaded here: it parses XML, which few requests need.
      const { fetchSpMetadata, parseSpMetadata } =
        await import("../saml/sp-metadata");

      const xml = "url" in input ? await fetchSpMetadata(input.url) : input.xml;

      return c.json({ ok: true as const, draft: parseSpMetadata(xml) });
    }
  )
  .get("/saml-applications/:id", async (c) => {
    const [application] = await createDb(c.env.DB)
      .select({
        spSigningCertificate: samlApplications.spSigningCertificate,
      })
      .from(samlApplications)
      .where(eq(samlApplications.id, c.req.param("id")))
      .limit(1);

    if (!application) {
      return apiError(c, 404, "NOT_FOUND", "SAML application not found");
    }

    return c.json({ ok: true as const, ...application });
  })
  .post(
    "/saml-applications/validate",
    zValidator("json", createSamlApplicationSchema),
    async (c) => {
      const checked = await checkRegistration(
        createDb(c.env.DB),
        c.req.valid("json")
      );

      if ("problem" in checked) {
        return apiError(c, 400, "BAD_REQUEST", checked.problem);
      }

      return c.json({ ok: true as const });
    }
  )
  .post(
    "/saml-applications",
    changesAccess,
    zValidator("json", createSamlApplicationSchema),
    async (c) => {
      const input = c.req.valid("json");
      const db = createDb(c.env.DB);
      const checked = await checkRegistration(db, input);

      if ("problem" in checked) {
        return apiError(c, 400, "BAD_REQUEST", checked.problem);
      }

      const { certificate } = checked;

      const id = createId("sapp");
      const now = new Date();

      try {
        await db.batch(
          savedSamlAppStatements(
            db,
            {
              id,
              name: input.name,
              entityId: input.entityId,
              acsUrl: input.acsUrl,
              nameIdFormat: input.nameIdFormat,
              emailAttributeName: input.emailAttributeName,
              nameAttributeName: input.nameAttributeName,
              groupsAttributeName: input.groupsAttributeName,
              firstNameAttributeName: input.firstNameAttributeName,
              lastNameAttributeName: input.lastNameAttributeName,
              signResponse: input.signResponse,
              requireSignedAuthnRequests: input.requireSignedAuthnRequests,
              spSigningCertificate: certificate,
              allowIdpInitiated: input.allowIdpInitiated,
              enabled: input.enabled,
              createdByUserId: c.get("user").id,
              createdAt: now,
              updatedAt: now,
            },
            input.accessTeams
          )
        );
      } catch (error) {
        const [conflict] = await db
          .select({ id: samlApplications.id })
          .from(samlApplications)
          .where(eq(samlApplications.entityId, input.entityId))
          .limit(1);

        if (conflict) {
          return apiError(
            c,
            409,
            "CONFLICT",
            "SAML Entity ID is already registered"
          );
        }

        throw error;
      }

      return c.json({ ok: true as const, applicationId: id }, 201);
    }
  )
  .patch(
    "/saml-applications/:id",
    changesAccess,
    zValidator("json", updateSamlApplicationSchema),
    async (c) => {
      const input = c.req.valid("json");
      const db = createDb(c.env.DB);
      const applicationId = c.req.param("id");

      const [application] = await db
        .select({
          entityId: samlApplications.entityId,
          spSigningCertificate: samlApplications.spSigningCertificate,
          requireSignedAuthnRequests:
            samlApplications.requireSignedAuthnRequests,
        })
        .from(samlApplications)
        .where(eq(samlApplications.id, applicationId))
        .limit(1);

      if (!application) {
        return apiError(c, 404, "NOT_FOUND", "SAML application not found");
      }

      const referenceError = await validateReferences(db, {
        accessTeams: input.accessTeams ?? [],
      });

      if (referenceError) {
        return apiError(c, 400, "BAD_REQUEST", referenceError);
      }

      const checked = samlCertificate({ ...application, ...input });

      if ("problem" in checked) {
        return apiError(c, 400, "BAD_REQUEST", checked.problem);
      }

      const { accessTeams, ...fields } = input;

      const signingChanged =
        input.spSigningCertificate !== undefined ||
        input.requireSignedAuthnRequests !== undefined;

      try {
        await db.batch([
          db
            .update(samlApplications)
            .set({
              ...fields,
              entityId:
                input.entityId === undefined
                  ? undefined
                  : lockedEntityId(db, input.entityId),
              // Keep the validated signing requirement and certificate together.
              spSigningCertificate: signingChanged
                ? checked.certificate
                : undefined,
              requireSignedAuthnRequests: signingChanged
                ? (input.requireSignedAuthnRequests ??
                  application.requireSignedAuthnRequests)
                : undefined,
              updatedAt: new Date(),
            })
            .where(eq(samlApplications.id, applicationId)),
          ...samlChangeStatements(db, applicationId, accessTeams),
        ]);
      } catch (error) {
        if (entityIdLocked(error)) {
          return apiError(c, 409, "CONFLICT", ENTITY_ID_LOCKED_MESSAGE);
        }

        const [conflict] = await db
          .select({ id: samlApplications.id })
          .from(samlApplications)
          .where(
            and(
              eq(
                samlApplications.entityId,
                input.entityId ?? application.entityId
              ),
              ne(samlApplications.id, applicationId)
            )
          )
          .limit(1);

        if (conflict) {
          return apiError(
            c,
            409,
            "CONFLICT",
            "SAML Entity ID is already registered"
          );
        }

        throw error;
      }

      return c.json({ ok: true as const });
    }
  )
  .delete("/saml-applications/:id", changesAccess, async (c) => {
    const db = createDb(c.env.DB);
    const applicationId = c.req.param("id");

    const removed = await db
      .delete(samlApplications)
      .where(eq(samlApplications.id, applicationId))
      .returning({ id: samlApplications.id });

    if (removed.length === 0) {
      return apiError(c, 404, "NOT_FOUND", "SAML application not found");
    }

    return c.json({ ok: true as const });
  })
  .onError(samlAdminError);
