import { ProtocolError } from "@modelcontextprotocol/server";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { env as workerEnv } from "cloudflare:workers";
import { z } from "zod";

import { createDb } from "../db/client";
import type { Database } from "../db/client";
import { eventReader, receives, subscriptionArguments } from "../events/access";
import type { EventPrincipal } from "../events/access";
import { offeredEvent, offeredEvents } from "../events/catalog";
import type { OfferedEvent } from "../events/catalog";
import { accessRevoked, EventError } from "../events/errors";
import { listenToEventHub } from "../events/hub";
import {
  occurrence,
  parseCursor,
  scanJournal,
  startPosition,
} from "../events/journal";
import { subscribe, unsubscribe } from "../events/subscriptions";
import { jsonObjectSchema } from "../lib/json";
import type { JsonObject } from "../lib/json";
import { accessTokenLive } from "../oidc/service";

/** The Events extension's identifier, in capabilities. */
export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

/** How often a poller is asked to come back. */
const NEXT_POLL_MS = 30_000;

/** Events one poll returns when the client names no cap, and at most. */
const DEFAULT_POLL_EVENTS = 50;
const MAX_POLL_EVENTS = 100;

/** A stream's heartbeat: the client's wish within these bounds, else the default. */
const MIN_HEARTBEAT_MS = 10_000;
const MAX_HEARTBEAT_MS = 55_000;
const DEFAULT_HEARTBEAT_MS = 30_000;

/**
 * How often a stream checks that its person may still read the event, for
 * a change that did not wake it through the hub (`pokeEventAccess`).
 */
const ACCESS_CHECK_MS = 5 * 60 * 1000;

const SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId";

/** Every delivery mode, which every event offers. */
const DELIVERY_MODES = ["poll", "push", "webhook"];

const nameField = z.string().min(1).max(200);
const cursorField = z.string().max(100).nullable().optional();
const maxAgeField = z.number().int().min(0).optional();

const pollParams = z.object({
  name: nameField,
  arguments: jsonObjectSchema.optional(),
  cursor: cursorField,
  maxAgeMs: maxAgeField,
  maxEvents: z.number().int().min(1).optional(),
});

const streamParams = z.object({
  name: nameField,
  arguments: jsonObjectSchema.optional(),
  cursor: cursorField,
  maxAgeMs: maxAgeField,
  heartbeatMs: z.number().int().min(0).optional(),
});

const subscribeParams = z.object({
  name: nameField,
  arguments: jsonObjectSchema.optional(),
  delivery: z.object({
    mode: z.literal("webhook"),
    url: z.string().max(4096),
    secret: z.string().max(200),
  }),
  cursor: cursorField,
  maxAgeMs: maxAgeField,
  ttlMs: z.number().int().min(0).nullable().optional(),
});

const unsubscribeParams = z.object({
  name: nameField,
  arguments: jsonObjectSchema.optional(),
  delivery: z.object({ url: z.string().max(4096) }),
});

/** A stream's current wait: what ends it. */
type Waiting = { wake?: () => void };

/** Who the request acts for, and with what its token may do. */
export type EventsContext = {
  env: Env;
  principal: EventPrincipal;
  scopes: readonly string[];
  /** The request's access token: a stream ends when it expires or is revoked. */
  token: { hash: string; expiresAt: Date };
};

/** Runs a handler, answering an `EventError` as its JSON-RPC error. */
async function answering<Result>(handler: () => Promise<Result>) {
  try {
    return await handler();
  } catch (error) {
    if (error instanceof EventError) {
      throw new ProtocolError(error.code, error.errorName, error.data);
    }

    throw error;
  }
}

/** The event a request names, which the person may read with these arguments. */
async function subscription(
  db: Database,
  context: EventsContext,
  params: { name: string; arguments?: z.infer<typeof jsonObjectSchema> }
) {
  const event = offeredEvent(params.name);

  if (!event) throw new EventError("NotFound", { kind: "event" });

  const reader = await eventReader(
    db,
    context.principal,
    event,
    context.scopes
  );

  if (!reader) throw new EventError("Forbidden", { reason: "Not allowed" });

  return {
    event,
    reader,
    args: subscriptionArguments(event, reader, params.arguments),
  };
}

function describe(event: OfferedEvent) {
  return {
    name: event.name,
    description: event.description,
    delivery: DELIVERY_MODES,
    inputSchema: z.toJSONSchema(event.subscriptionArguments, { io: "input" }),
    payloadSchema: z.toJSONSchema(event.payload),
  };
}

async function poll(
  context: EventsContext,
  params: z.infer<typeof pollParams>
) {
  const db = createDb(context.env.DB);
  const { event, reader, args } = await subscription(db, context, params);
  const cursor = parseCursor(params.cursor);

  const start = await startPosition(db, {
    eventType: event.name,
    cursor,
    maxAgeMs: params.maxAgeMs,
  });

  // No cursor: from now, with nothing to replay.
  if (cursor === null) {
    return {
      resultType: "complete",
      events: [],
      cursor: String(start.position),
      truncated: false,
      hasMore: false,
      nextPollMs: NEXT_POLL_MS,
    };
  }

  const scan = await scanJournal(db, {
    eventType: event.name,
    after: start.position,
    maxEvents: Math.min(
      params.maxEvents ?? DEFAULT_POLL_EVENTS,
      MAX_POLL_EVENTS
    ),
    matches: receives(event, reader, args),
  });

  return {
    resultType: "complete",
    events: scan.events.map((row) => occurrence(row)),
    cursor: String(scan.position),
    truncated: start.truncated,
    hasMore: scan.hasMore,
    nextPollMs: NEXT_POLL_MS,
  };
}

/**
 * `events/stream`: confirms the subscription, sends the events after its
 * cursor, then each new one as the hub wakes it, with a heartbeat carrying
 * the cursor whenever nothing else was sent for a while. Ends when the
 * client goes, or with `terminated` when the person loses access or its
 * token expires or is revoked: checked when the hub says access may have
 * narrowed, every few minutes, and when the token expires.
 */
async function stream(
  context: EventsContext,
  params: z.infer<typeof streamParams>,
  ctx: ServerContext
) {
  // The plain binding, which reaches the primary: the request's D1 session
  // may read a replica that has not yet seen what the hub woke it for (a
  // journaled event, a revoked token).
  const db = createDb(workerEnv.DB);
  const { event, args, reader } = await subscription(db, context, params);
  const cursor = parseCursor(params.cursor);
  const meta = { [SUBSCRIPTION_ID]: ctx.mcpReq.id };
  const { signal } = ctx.mcpReq;

  const waiting: Waiting = {};

  const state = {
    /** The journal has events the stream has not read yet. */
    journaled: false,
    /** The hub went away (a restart): the stream ends, the client reconnects. */
    hubClosed: false,
    /** Access may have narrowed: the stream checks it before going on. */
    accessChanged: false,
    lastSent: Date.now(),
    lastChecked: Date.now(),
    reader,
    position: 0,
  };

  /** Ends the current wait, if any. */
  const woken = () => {
    const resolve = waiting.wake;
    waiting.wake = undefined;
    resolve?.();
  };

  // Listening before the first read, so nothing journaled in between is missed.
  const socket = await listenToEventHub(context.env, {
    onJournaled: () => {
      state.journaled = true;
      woken();
    },
    onAccess: () => {
      state.accessChanged = true;
      woken();
    },
  });

  socket.addEventListener("close", () => {
    state.hubClosed = true;
    woken();
  });
  signal.addEventListener("abort", woken, { once: true });

  const heartbeatMs = Math.min(
    MAX_HEARTBEAT_MS,
    Math.max(MIN_HEARTBEAT_MS, params.heartbeatMs ?? DEFAULT_HEARTBEAT_MS)
  );

  const send = async (method: string, notification: JsonObject) => {
    state.lastSent = Date.now();
    await ctx.mcpReq.notify({
      method,
      params: { ...notification, _meta: meta },
    });
  };

  const ended = () => signal.aborted || state.hubClosed;

  /** Sends what the journal has after the stream's position, in order. */
  const read = async () => {
    state.journaled = false;

    const scan = await scanJournal(db, {
      eventType: event.name,
      after: state.position,
      maxEvents: MAX_POLL_EVENTS,
      matches: receives(event, state.reader, args),
    });

    for (const row of scan.events) {
      // Access may have narrowed meanwhile: the rest waits for the check.
      if (state.accessChanged) {
        state.journaled = true;

        return;
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- events go out one by one, in order
      await send(
        "notifications/events/event",
        occurrence(row, String(row.seq))
      );
      state.position = row.seq;
    }

    state.position = scan.position;

    // Never clears a wake the hub sent while the scan ran.
    if (scan.hasMore) state.journaled = true;
  };

  /** Waits for the hub, the next heartbeat or the next access check. */
  const wait = () =>
    new Promise<void>((resolve) => {
      const until = Math.min(
        state.lastSent + heartbeatMs,
        state.lastChecked + ACCESS_CHECK_MS,
        context.token.expiresAt.getTime()
      );

      const timer = setTimeout(woken, Math.max(0, until - Date.now()));

      waiting.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  /** One turn of the stream; whether it goes on. */
  const turn = async () => {
    // Access first, so nothing goes out with a reader that is out of date.
    if (
      state.accessChanged ||
      Date.now() - state.lastChecked >= ACCESS_CHECK_MS ||
      Date.now() >= context.token.expiresAt.getTime()
    ) {
      state.accessChanged = false;
      state.lastChecked = Date.now();

      // The token it was opened with must still be good, and the person's access.
      const current =
        (await accessTokenLive(db, context.token.hash)) &&
        (await eventReader(db, context.principal, event));

      if (!current) {
        await send("notifications/events/terminated", {
          error: accessRevoked().toJson(),
        });

        return false;
      }

      state.reader = current;
    }

    if (state.journaled) await read();

    if (Date.now() - state.lastSent >= heartbeatMs) {
      await send("notifications/events/heartbeat", {
        cursor: String(state.position),
      });
    }

    if (!state.journaled && !state.accessChanged && !ended()) await wait();

    return !ended();
  };

  try {
    const start = await startPosition(db, {
      eventType: event.name,
      cursor,
      maxAgeMs: params.maxAgeMs,
    });

    state.position = start.position;

    await send("notifications/events/active", {
      cursor: String(start.position),
      truncated: start.truncated,
      heartbeatMs,
    });

    // Replays what came after the cursor first, then waits for more.
    if (cursor !== null) state.journaled = true;

    // oxlint-disable-next-line eslint/no-await-in-loop -- the stream's turns run one after another until it ends
    while (await turn());
  } finally {
    try {
      socket.close(1000, "Event stream closed");
    } catch {
      // The hub closed it.
    }
  }

  return { resultType: "complete", _meta: meta };
}

/**
 * The MCP Events extension (docs/mcp-and-jmap.md#events) on one request's server:
 * `events/list`, `events/poll`, `events/stream`, `events/subscribe` and
 * `events/unsubscribe`, for the person and app the token is for.
 */
export function registerEvents(server: McpServer, context: EventsContext) {
  const low = server.server;

  low.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } });

  low.setRequestHandler(
    "events/list",
    { params: z.object({ cursor: z.string().optional() }).optional() },
    async () => {
      const db = createDb(context.env.DB);

      // Only what the person may subscribe to: its scope, grant and permissions.
      const readable = await Promise.all(
        offeredEvents().map(async (event) =>
          (await eventReader(db, context.principal, event, context.scopes))
            ? [describe(event)]
            : []
        )
      );

      return { resultType: "complete", events: readable.flat() };
    }
  );

  low.setRequestHandler("events/poll", { params: pollParams }, (params) =>
    answering(() => poll(context, params))
  );

  low.setRequestHandler(
    "events/stream",
    { params: streamParams },
    (params, ctx) => answering(() => stream(context, params, ctx))
  );

  low.setRequestHandler(
    "events/subscribe",
    { params: subscribeParams },
    (params) =>
      answering(() =>
        subscribe(context.env, context.principal, context.scopes, params)
      )
  );

  low.setRequestHandler(
    "events/unsubscribe",
    { params: unsubscribeParams },
    (params) =>
      answering(() => unsubscribe(context.env, context.principal, params))
  );
}
