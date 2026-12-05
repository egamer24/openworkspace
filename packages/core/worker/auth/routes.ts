import { Hono } from "hono";
import type { Context } from "hono";

import type { AccessLinkKind } from "../../shared/auth";
import { createDb } from "../db/client";
import { applyDeclarations } from "../declarations";
import type { AppEnv } from "../env";
import { apiError } from "../lib/http";
import {
  clientAddress,
  overRateLimit,
  rateLimitedResponse,
} from "../lib/rate-limit";
import type { RateLimitBinding } from "../lib/rate-limit";
import { zValidator } from "../lib/validator";
import { browserLoginTransaction } from "../oidc/transaction";
import { browserSamlTransaction } from "../saml/transaction";
import { accessChanged } from "../sso/access";
import { deferWebhookTask, queueUserWebhookEvent } from "../webhooks/service";
import { deleteAvatar, uploadAvatar } from "./avatar";
import { connectedAppRoutes } from "./connected-app-routes";
import { refreshDeviceSession, registerDeviceSession } from "./dbsc";
import { AuthRequestError } from "./errors";
import { requireSessionAuth } from "./middleware";
import {
  authenticationVerificationSchema,
  bootstrapInputSchema,
  loginOptionsSchema,
  registrationVerificationSchema,
} from "./schemas";
import {
  beginAccessLinkRegistration,
  beginBootstrap,
  beginLogin,
  finishAccessLinkRegistration,
  finishBootstrap,
  finishLogin,
  getAccessLinkPreview,
} from "./service";
import { destroySession, establishSession } from "./session";
import { accountSessionRoutes } from "./session-routes";
import { completeSignIn, signInError } from "./sign-in";

/**
 * Per-address throttles for the ceremonies that guess at nothing but cost
 * work: sign-in, first-administrator setup, and invitation and recovery
 * links (looking one up, and redeeming it).
 */
const authLimits = {
  "passkey-login": ["RATE_LIMIT_30", "Too many authentication attempts"],
  bootstrap: ["RATE_LIMIT_10", "Too many setup attempts"],
  "access-link": ["RATE_LIMIT_30", "Too many attempts with this link"],
} as const satisfies Record<string, readonly [RateLimitBinding, string]>;

async function rateLimitAuth(
  c: Context<AppEnv>,
  action: keyof typeof authLimits = "passkey-login"
) {
  const [binding, message] = authLimits[action];

  if (!(await overRateLimit(c, binding, action, clientAddress(c.req.raw)))) {
    return null;
  }

  return rateLimitedResponse(c, message);
}

function accessLinkRoutes(kind: AccessLinkKind) {
  return new Hono<AppEnv>()
    .use(
      "*",
      async (c, next) => (await rateLimitAuth(c, "access-link")) ?? next()
    )
    .get("/:token", async (c) => {
      try {
        const accessLink = await getAccessLinkPreview(
          createDb(c.env.DB),
          c.req.param("token"),
          kind
        );

        return c.json({
          ok: true as const,
          accessLink,
        });
      } catch (error) {
        if (!(error instanceof AuthRequestError)) throw error;

        return apiError(c, 404, "NOT_FOUND", error.message);
      }
    })
    .post("/:token/options", async (c) => {
      const result = await beginAccessLinkRegistration(
        createDb(c.env.DB),
        c.env,
        c.req.param("token"),
        kind
      );

      return c.json({
        ok: true as const,
        options: result.options,
        challengeId: result.challenge.id,
      });
    })
    .post(
      "/:token/verify",
      zValidator("json", registrationVerificationSchema),
      async (c) => {
        const db = createDb(c.env.DB);
        const input = c.req.valid("json");

        const userId = await finishAccessLinkRegistration(
          c.env,
          db,
          input.challengeId,
          input.response,
          kind
        );

        await establishSession(db, c, userId);

        if (kind === "invitation") {
          // Newly active people may be due in provisioned applications.
          await accessChanged(c.env);
          deferWebhookTask((eventId) =>
            queueUserWebhookEvent(c.env, "user.joined", userId, eventId)
          );
        }

        return c.json({ ok: true as const });
      }
    );
}

export const authRoutes = new Hono<AppEnv>()
  .use(
    "/bootstrap/*",
    async (c, next) => (await rateLimitAuth(c, "bootstrap")) ?? next()
  )
  .post(
    "/bootstrap/options",
    zValidator("json", bootstrapInputSchema),
    async (c) => {
      const result = await beginBootstrap(
        createDb(c.env.DB),
        c.env,
        c.req.valid("json")
      );

      return c.json({
        ok: true as const,
        options: result.options,
        challengeId: result.challenge.id,
      });
    }
  )
  .post(
    "/bootstrap/verify",
    zValidator("json", registrationVerificationSchema),
    async (c) => {
      const db = createDb(c.env.DB);
      const input = c.req.valid("json");

      const userId = await finishBootstrap(
        db,
        input.challengeId,
        input.response
      );

      await establishSession(db, c, userId);
      // What alchemy.run.ts declares needed an administrator to own it.
      await applyDeclarations(c.env);

      return c.json({ ok: true as const });
    }
  )
  .post(
    "/login/options",
    zValidator("query", loginOptionsSchema),
    async (c) => {
      const limited = await rateLimitAuth(c);

      if (limited) return limited;

      const db = createDb(c.env.DB);
      const { oidcRequestId, samlRequestId } = c.req.valid("query");

      if (oidcRequestId) {
        await browserLoginTransaction(db, c, oidcRequestId);
      }

      if (samlRequestId) {
        await browserSamlTransaction(db, c, samlRequestId);
      }

      const result = await beginLogin(db, c.env, {
        oidcRequestId,
        samlRequestId,
      });

      return c.json({
        ok: true as const,
        options: result.options,
        challengeId: result.challenge.id,
      });
    }
  )
  .post(
    "/login/verify",
    zValidator("json", authenticationVerificationSchema),
    async (c) => {
      const limited = await rateLimitAuth(c);

      if (limited) return limited;

      const db = createDb(c.env.DB);
      const input = c.req.valid("json");
      const result = await finishLogin(db, input.challengeId, input.response);

      return c.json({
        ok: true as const,
        ...(await completeSignIn(db, c, result.userId, result)),
      });
    }
  )
  // Device-bound sessions (dbsc.ts): the browser binds and renews them itself.
  .post("/session/register", (c) => registerDeviceSession(c))
  .post("/session/refresh", (c) => refreshDeviceSession(c))
  .route("/invitation", accessLinkRoutes("invitation"))
  .route("/recovery", accessLinkRoutes("recovery"))
  .route("/sessions", accountSessionRoutes)
  .route("/connected-apps", connectedAppRoutes)
  .post("/avatar", requireSessionAuth, (c) => uploadAvatar(c))
  .delete("/avatar", requireSessionAuth, (c) => deleteAvatar(c))
  .post("/logout", requireSessionAuth, async (c) => {
    await destroySession(createDb(c.env.DB), c, {
      sessionId: c.get("sessionId"),
      userId: c.get("user").id,
    });

    return c.json({ ok: true as const });
  })
  .onError(signInError);
