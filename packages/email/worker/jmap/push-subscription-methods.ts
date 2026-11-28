/** PushSubscription/get and /set (RFC 8620 §7.2). */
import { inJsonList, createDb } from "@open-workspace/core/module";
import { waitUntil } from "cloudflare:workers";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { jmapPushSubscriptions } from "../db/schema";
import { isPublicPushEndpoint } from "../mail/push-endpoint";
import type { JsonObject, RequestState } from "./method-core";
import {
  MethodError,
  idList,
  invalidProperties,
  pick,
  properties,
  setObjects,
  setResult,
  utcDate,
} from "./method-core";
import {
  newVerificationCode,
  sendVerification,
  subscriptionExpiry,
} from "./push";

// --------------------------------------------------------- push (RFC 8620 §7.2)

const MAX_PUSH_SUBSCRIPTIONS = 20;

type PushSubscriptionRow = typeof jmapPushSubscriptions.$inferSelect;

/** url and keys are never returned (§7.2.1). */
function pushSubscriptionObject(row: PushSubscriptionRow) {
  return {
    id: row.id,
    deviceClientId: row.deviceClientId,
    verificationCode: row.verifiedAt ? row.verificationCode : null,
    expires: row.expiresAt.toISOString(),
    types: row.typesJson,
  };
}

/** The data types to push; null is all of them. */
const pushTypes = z.array(z.string()).nullish();

/** A PushSubscription create object (RFC 8620 §7.2). */
const pushSubscriptionCreate = z.object({
  deviceClientId: z.string().min(1),
  url: z
    .url()
    .max(4096)
    .refine(isPublicPushEndpoint, "url must be a public https URL")
    .transform((url) => new URL(url).toString()),
  keys: z.object({ p256dh: z.string(), auth: z.string() }).nullish(),
  verificationCode: z
    .never({ error: "verificationCode is set by update" })
    .optional(),
  expires: utcDate.nullish(),
  types: pushTypes,
});

/** Only these change after a subscription is created. */
const pushSubscriptionPatch = z.strictObject({
  verificationCode: z.string().optional(),
  expires: utcDate.nullish(),
  types: pushTypes,
});

function ownSubscriptions(state: RequestState) {
  return and(
    eq(jmapPushSubscriptions.userId, state.context.user.id),
    eq(jmapPushSubscriptions.clientId, state.context.clientId)
  );
}

export const pushSubscriptionGetArguments = z.object({
  ids: idList.nullish(),
  properties,
});

export async function pushSubscriptionGet(
  state: RequestState,
  args: z.output<typeof pushSubscriptionGetArguments>
) {
  const db = createDb(state.context.env.DB);
  const ids = args.ids ?? null;

  const rows = ids
    ? await db
        .select()
        .from(jmapPushSubscriptions)
        .where(
          and(
            ownSubscriptions(state),
            inJsonList(jmapPushSubscriptions.id, ids)
          )
        )
    : await db
        .select()
        .from(jmapPushSubscriptions)
        .where(ownSubscriptions(state));

  const found = new Set(rows.map((row) => row.id));

  return {
    list: rows.map((row) => pick(pushSubscriptionObject(row), args.properties)),
    notFound: ids ? ids.filter((id) => !found.has(id)) : [],
  };
}

export const pushSubscriptionSetArguments = z.object({
  /** Push subscriptions have no state (§7.2): any given state mismatches. */
  ifInState: z.string().nullish(),
  create: setObjects,
  update: setObjects,
  destroy: idList.nullish(),
});

async function createPushSubscriptions(
  state: RequestState,
  create: JsonObject
) {
  const db = createDb(state.context.env.DB);
  const created = new Map<string, JsonObject>();
  const notCreated = new Map<string, JsonObject>();
  const entries = Object.entries(create);

  if (!entries.length) return { created, notCreated };

  // The devices with a subscription; a device has one, and a new one replaces it.
  const devices = new Set(
    (
      await db
        .select({ deviceClientId: jmapPushSubscriptions.deviceClientId })
        .from(jmapPushSubscriptions)
        .where(eq(jmapPushSubscriptions.userId, state.context.user.id))
    ).map((row) => row.deviceClientId)
  );

  const rows: PushSubscriptionRow[] = [];

  for (const [creationId, input] of entries) {
    const parsed = pushSubscriptionCreate.safeParse(input);

    if (!parsed.success) {
      notCreated.set(creationId, invalidProperties(parsed.error.issues));
      continue;
    }

    const subscription = parsed.data;

    if (subscription.keys && !state.context.vapid) {
      notCreated.set(creationId, {
        type: "invalidProperties",
        properties: ["keys"],
        description: "Web Push is not configured on this server",
      });
      continue;
    }

    const others =
      devices.size - (devices.has(subscription.deviceClientId) ? 1 : 0);

    if (others >= MAX_PUSH_SUBSCRIPTIONS) {
      notCreated.set(creationId, {
        type: "overQuota",
        description: `At most ${MAX_PUSH_SUBSCRIPTIONS} push subscriptions`,
      });
      continue;
    }

    devices.add(subscription.deviceClientId);

    const row: PushSubscriptionRow = {
      id: crypto.randomUUID(),
      userId: state.context.user.id,
      clientId: state.context.clientId,
      deviceClientId: subscription.deviceClientId,
      url: subscription.url,
      p256dh: subscription.keys?.p256dh ?? null,
      auth: subscription.keys?.auth ?? null,
      verificationCode: newVerificationCode(),
      verifiedAt: null,
      expiresAt: subscriptionExpiry(subscription.expires),
      typesJson: subscription.types ?? null,
      createdAt: new Date(),
    };

    rows.push(row);
    state.createdIds.set(creationId, row.id);
    created.set(creationId, {
      id: row.id,
      expires: row.expiresAt.toISOString(),
    });
  }

  // In order: a later subscription for the same device replaces an earlier one.
  const [first, ...rest] = rows.flatMap((row) => [
    db
      .delete(jmapPushSubscriptions)
      .where(
        and(
          eq(jmapPushSubscriptions.userId, row.userId),
          eq(jmapPushSubscriptions.deviceClientId, row.deviceClientId)
        )
      ),
    db.insert(jmapPushSubscriptions).values(row),
  ]);

  if (first) await db.batch([first, ...rest]);

  for (const row of rows) {
    waitUntil(
      sendVerification(row, state.context.vapid).catch((error) => {
        console.error(
          "Could not send JMAP push verification",
          error instanceof Error ? error.message : String(error)
        );
      })
    );
  }

  return { created, notCreated };
}

async function updatePushSubscriptions(
  state: RequestState,
  update: JsonObject
) {
  const db = createDb(state.context.env.DB);
  const updated = new Map<string, JsonObject | null>();
  const notUpdated = new Map<string, JsonObject>();
  const entries = Object.entries(update);

  if (!entries.length) return { updated, notUpdated };

  const rows = new Map(
    (
      await db
        .select()
        .from(jmapPushSubscriptions)
        .where(
          and(
            ownSubscriptions(state),
            inJsonList(
              jmapPushSubscriptions.id,
              entries.map(([id]) => id)
            )
          )
        )
    ).map((row) => [row.id, row])
  );

  const changed: Pick<
    PushSubscriptionRow,
    "id" | "verifiedAt" | "expiresAt" | "typesJson"
  >[] = [];

  for (const [id, input] of entries) {
    const row = rows.get(id);

    if (!row) {
      notUpdated.set(id, { type: "notFound" });
      continue;
    }

    const parsed = pushSubscriptionPatch.safeParse(input);

    if (!parsed.success) {
      notUpdated.set(id, invalidProperties(parsed.error.issues));
      continue;
    }

    const patch = parsed.data;

    if (
      patch.verificationCode !== undefined &&
      patch.verificationCode !== row.verificationCode
    ) {
      notUpdated.set(id, {
        type: "invalidProperties",
        properties: ["verificationCode"],
        description: "The verification code does not match",
      });
      continue;
    }

    const expiresAt =
      patch.expires === undefined
        ? row.expiresAt
        : subscriptionExpiry(patch.expires);

    changed.push({
      id,
      verifiedAt:
        patch.verificationCode === undefined
          ? row.verifiedAt
          : (row.verifiedAt ?? new Date()),
      expiresAt,
      typesJson: patch.types === undefined ? row.typesJson : patch.types,
    });

    // The server may shorten the asked expiry; then it says what it chose.
    const askedExpiry = patch.expires ? Date.parse(patch.expires) : null;

    updated.set(
      id,
      askedExpiry !== null && askedExpiry !== expiresAt.getTime()
        ? { expires: expiresAt.toISOString() }
        : null
    );
  }

  const [first, ...rest] = changed.map(({ id, ...values }) =>
    db
      .update(jmapPushSubscriptions)
      .set(values)
      .where(eq(jmapPushSubscriptions.id, id))
  );

  if (first) await db.batch([first, ...rest]);

  return { updated, notUpdated };
}

export async function pushSubscriptionSet(
  state: RequestState,
  args: z.output<typeof pushSubscriptionSetArguments>
) {
  const db = createDb(state.context.env.DB);

  if (args.ifInState != null) throw new MethodError("stateMismatch");

  const { created, notCreated } = await createPushSubscriptions(
    state,
    args.create ?? {}
  );

  const { updated, notUpdated } = await updatePushSubscriptions(
    state,
    args.update ?? {}
  );

  const destroyIds = args.destroy ?? [];

  const removed = destroyIds.length
    ? await db
        .delete(jmapPushSubscriptions)
        .where(
          and(
            ownSubscriptions(state),
            inJsonList(jmapPushSubscriptions.id, destroyIds)
          )
        )
        .returning({ id: jmapPushSubscriptions.id })
    : [];

  const destroyed = new Set(removed.map((row) => row.id));
  const notDestroyed = new Map<string, JsonObject>();

  for (const id of destroyIds) {
    if (!destroyed.has(id)) notDestroyed.set(id, { type: "notFound" });
  }

  return {
    created: setResult(created),
    updated: setResult(updated),
    destroyed: destroyed.size ? [...destroyed] : null,
    notCreated: setResult(notCreated),
    notUpdated: setResult(notUpdated),
    notDestroyed: setResult(notDestroyed),
  };
}
