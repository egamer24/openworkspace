import { beforeAll, describe, expect, it } from "bun:test";

import { Webhook } from "standardwebhooks";
import { z } from "zod";

import { required } from "../../shared/invariant.ts";
import { env, hooks, useFreshWorkspace, worker } from "../../testing/client.ts";
import { internet } from "../../testing/internet.ts";
import {
  approveConsent,
  MCP_TEST_ORIGIN,
  MCP_TEST_REDIRECT,
  mcpAccessToken,
  pkcePair,
} from "../../testing/mcp-oauth.ts";
import { jsonObjectSchema } from "../../worker/lib/json.ts";
import type { JsonObject } from "../../worker/lib/json.ts";

useFreshWorkspace();

const origin = "http://example.test";
const PROTOCOL = "2026-07-28";
const EVENTS = "io.modelcontextprotocol/events";

/** A Standard Webhooks secret, as a client generates one. */
const secret = `whsec_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`;

let cookie = "";
let token = "";

const rpcAnswer = z.object({
  result: jsonObjectSchema.optional(),
  error: z
    .object({
      code: z.number(),
      message: z.string(),
      data: jsonObjectSchema.optional(),
    })
    .optional(),
});

const pollResult = z.object({
  resultType: z.literal("complete"),
  events: z.array(
    z.object({
      eventId: z.string(),
      name: z.string(),
      timestamp: z.string(),
      data: jsonObjectSchema,
    })
  ),
  cursor: z.string(),
  truncated: z.boolean(),
  hasMore: z.boolean(),
  nextPollMs: z.number(),
});

const subscribeResult = z.object({
  id: z.string(),
  refreshBefore: z.string(),
  cursor: z.string(),
  truncated: z.boolean(),
  deliveryStatus: z
    .object({
      active: z.boolean(),
      lastDeliveryAt: z.string().nullable(),
      lastError: z.string().nullable(),
    })
    .optional(),
});

const consumed = z.object({
  outcomes: z.array(z.object({ ack: z.boolean(), retry: z.boolean() })),
  sent: z.array(jsonObjectSchema),
});

function mcp(
  method: string,
  params: JsonObject = {},
  options: { bearer?: string; name?: string } = {}
) {
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${options.bearer ?? token}`,
    "content-type": "application/json",
    "mcp-method": method,
    "mcp-protocol-version": PROTOCOL,
  });

  const name = z.string().safeParse(options.name ?? params.name).data;

  if (name !== undefined) headers.set("mcp-name", name);

  return worker.fetch(
    new Request(`${origin}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL,
            "io.modelcontextprotocol/clientInfo": {
              name: "events-test",
              version: "1.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {
              extensions: { [EVENTS]: {} },
            },
          },
        },
      }),
    })
  );
}

async function call(
  method: string,
  params: JsonObject = {},
  options: { bearer?: string } = {}
) {
  return rpcAnswer.parse(await (await mcp(method, params, options)).json());
}

async function result<T>(
  schema: z.ZodType<T>,
  method: string,
  params: JsonObject = {}
) {
  const answer = await call(method, params);

  expect(answer.error).toBeUndefined();

  return schema.parse(answer.result);
}

/** Runs the webhooks consumer on jobs; their outcomes and the jobs they queued. */
async function consume(...messages: { body: unknown; attempts?: number }[]) {
  return consumed.parse(await hooks.call("webhooks.consume", messages));
}

let eventCount = 0;

/**
 * A `user.updated` event for Ada, as the queue dispatches it, journaled;
 * the jobs journaling queued.
 */
async function userUpdated(occurredAt = Date.now()) {
  eventCount += 1;

  const dispatched = await consume({
    body: {
      type: "dispatch",
      eventId: `evt_events_${eventCount}`,
      eventType: "user.updated",
      occurredAt,
      source: {
        kind: "data",
        data: {
          user: {
            id: "usr_ada",
            name: `Ada ${eventCount}`,
            email: "ada@example.test",
            role: "member",
            status: "active",
            createdAt: "2026-11-01T00:00:00.000Z",
          },
        },
      },
    },
  });

  return { sent: await drain(dispatched.sent, "event-journal") };
}

/** Runs queued jobs of one type, and what they queue, until none is left. */
async function drain(sent: JsonObject[], type: string) {
  const jobs = sent.filter((job) => job.type === type);

  if (!jobs.length) return [];
  const run = await consume(...jobs.map((body) => ({ body })));

  return run.sent;
}

beforeAll(async () => {
  const bootstrap = await worker.fetch(
    new Request(`${origin}/api/auth/mock/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Admin", email: "admin@example.test" }),
    })
  );

  expect(bootstrap.status).toBe(200);
  cookie = required(
    bootstrap.headers.get("set-cookie")?.split(";", 1)[0],
    "signing in sets a session cookie"
  );
  token = (await mcpAccessToken(cookie, { scope: "people.read" })).accessToken;
});

/** Reads an SSE response's JSON-RPC messages one by one. */
function streamMessages(response: Response) {
  const reader = required(response.body, "a stream").getReader();
  const decoder = new TextDecoder();
  let buffered = "";

  const next = async (): Promise<JsonObject> => {
    const frame = /^data: (.*)$/mu.exec(buffered);

    if (frame?.[1] !== undefined) {
      buffered = buffered.slice((frame.index ?? 0) + frame[0].length);

      return jsonObjectSchema.parse(JSON.parse(frame[1]));
    }

    const chunk = await reader.read();

    if (chunk.done) throw new Error("The stream ended");
    buffered += decoder.decode(chunk.value);

    return next();
  };

  return { reader, next };
}

describe("MCP events", () => {
  it("advertises the extension and lists the events the token may read", async () => {
    const discovered = await call("server/discover");

    expect(
      z
        .object({
          capabilities: z.object({
            extensions: jsonObjectSchema,
          }),
        })
        .parse(discovered.result).capabilities.extensions
    ).toEqual({ [EVENTS]: {} });

    // A client on an older revision gets no events: they need 2026-07-28.
    const legacy = await worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "legacy-test", version: "1.0.0" },
          },
        }),
      })
    );

    const initialized = await legacy.text();

    expect(initialized).toContain('"protocolVersion":"2025-11-25"');
    expect(initialized).not.toContain(EVENTS);

    const listed = await result(
      z.object({
        events: z.array(
          z.object({
            name: z.string(),
            delivery: z.array(z.string()),
            inputSchema: jsonObjectSchema,
            payloadSchema: z.object({
              properties: jsonObjectSchema,
            }),
          })
        ),
      }),
      "events/list"
    );

    const updated = listed.events.find(
      (event) => event.name === "user.updated"
    );

    expect(updated?.delivery).toEqual(["poll", "push", "webhook"]);
    expect(Object.keys(updated?.payloadSchema.properties ?? {})).toEqual([
      "user",
    ]);

    // A member who manages apps, not people or teams, isn't offered their
    // events, though the token reads the directory.
    const invited = await worker.fetch(
      new Request(`${origin}/api/admin/invitations`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ name: "Member", email: "member@example.test" }),
      })
    );

    const memberId = z
      .object({ accessLink: z.object({ userId: z.string() }) })
      .parse(await invited.json()).accessLink.userId;

    await env.DB.prepare(
      "UPDATE users SET status = 'active', permissions = '[\"manage_apps\"]' WHERE id = ?"
    )
      .bind(memberId)
      .run();

    const login = await worker.fetch(
      new Request(`${origin}/api/auth/mock/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId: memberId }),
      })
    );

    const member = await mcpAccessToken(
      required(
        login.headers.get("set-cookie")?.split(";", 1)[0],
        "signing in sets a session cookie"
      ),
      { scope: "people.read" }
    );

    expect(member.scope).toContain("people.read");
    expect(
      (await call("events/list", {}, { bearer: member.accessToken })).result
        ?.events
    ).toEqual([]);

    // An app with only sign-in scopes may read no event.
    const other = await mcpAccessToken(cookie, { scope: "probe.read" });

    const empty = await call("events/list", {}, { bearer: other.accessToken });

    expect(empty.result?.events).toEqual([]);
    expect(
      (
        await call(
          "events/poll",
          { name: "user.updated", cursor: null },
          { bearer: other.accessToken }
        )
      ).error?.code
    ).toBe(-32_024);
  });

  it("polls from now, then gets what happened after its cursor", async () => {
    const start = await result(pollResult, "events/poll", {
      name: "user.updated",
      cursor: null,
    });

    expect(start).toMatchObject({
      events: [],
      truncated: false,
      hasMore: false,
    });

    await userUpdated();
    await userUpdated();

    const first = await result(pollResult, "events/poll", {
      name: "user.updated",
      cursor: start.cursor,
      maxEvents: 1,
    });

    expect(first.events).toEqual([
      {
        eventId: `evt_events_${eventCount - 1}`,
        name: "user.updated",
        timestamp: expect.any(String),
        data: {
          user: {
            id: "usr_ada",
            name: `Ada ${eventCount - 1}`,
            email: "ada@example.test",
            role: "member",
            status: "active",
          },
        },
      },
    ]);
    expect(first.hasMore).toBe(true);
    expect(first.nextPollMs).toBe(30_000);

    const second = await result(pollResult, "events/poll", {
      name: "user.updated",
      cursor: first.cursor,
    });

    expect(second.events.map((event) => event.eventId)).toEqual([
      `evt_events_${eventCount}`,
    ]);
    expect(second.hasMore).toBe(false);

    // A retried dispatch journals the event once.
    const again = await result(pollResult, "events/poll", {
      name: "user.updated",
      cursor: second.cursor,
    });

    expect(again.events).toEqual([]);
  });

  it("skips events older than maxAgeMs, or the journal no longer has, as a gap", async () => {
    const start = await result(pollResult, "events/poll", {
      name: "user.updated",
      cursor: null,
    });

    const quiet = await result(pollResult, "events/poll", {
      name: "user.joined",
      cursor: null,
    });

    await userUpdated(Date.now() - 60 * 60 * 1000);

    const recent = await result(pollResult, "events/poll", {
      name: "user.updated",
      cursor: start.cursor,
      maxAgeMs: 60_000,
    });

    expect(recent).toMatchObject({ events: [], truncated: true });

    // A fresh event, then one journaled late: only the old one before the
    // fresh one is skipped.
    await userUpdated();
    const fresh = `evt_events_${eventCount}`;
    await userUpdated(Date.now() - 60 * 60 * 1000);
    const late = `evt_events_${eventCount}`;

    const mixed = await result(pollResult, "events/poll", {
      name: "user.updated",
      cursor: start.cursor,
      maxAgeMs: 60_000,
    });

    expect(mixed.truncated).toBe(true);
    expect(mixed.events.map((event) => event.eventId)).toEqual([fresh, late]);

    // A week later the hourly job has removed it.
    await env.DB.prepare(
      "UPDATE event_journal SET journaled_at = journaled_at - 8 * 86400000"
    ).run();
    await hooks.scheduled();

    const gone = await result(pollResult, "events/poll", {
      name: "user.updated",
      cursor: start.cursor,
    });

    expect(gone).toMatchObject({ events: [], truncated: true });

    // Removing other events misses nothing of a type that had none.
    expect(
      await result(pollResult, "events/poll", {
        name: "user.joined",
        cursor: quiet.cursor,
      })
    ).toMatchObject({ events: [], truncated: false });
  });

  it("refuses unknown events, bad cursors and a Mcp-Name naming another event", async () => {
    expect(
      (await call("events/poll", { name: "user.vanished", cursor: null })).error
    ).toMatchObject({ code: -32_023, data: { kind: "event" } });
    expect(
      (await call("events/poll", { name: "user.updated", cursor: "soon" }))
        .error?.code
    ).toBe(-32_602);

    const mismatched = await mcp(
      "events/poll",
      { name: "user.updated", cursor: null },
      { name: "user.joined" }
    );

    expect(mismatched.status).toBe(400);
    expect(rpcAnswer.parse(await mismatched.json()).error?.code).toBe(-32_020);
  });

  it("streams events as they are journaled, after confirming the subscription", async () => {
    const { cursor } = await result(pollResult, "events/poll", {
      name: "user.updated",
      cursor: null,
    });

    const response = await mcp("events/stream", {
      name: "user.updated",
      cursor,
      heartbeatMs: 15_000,
    });

    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const { reader, next } = streamMessages(response);

    expect(await next()).toMatchObject({
      method: "notifications/events/active",
      params: {
        cursor,
        truncated: false,
        heartbeatMs: 15_000,
        _meta: { "io.modelcontextprotocol/subscriptionId": 7 },
      },
    });

    await userUpdated();

    expect(await next()).toMatchObject({
      method: "notifications/events/event",
      params: {
        eventId: `evt_events_${eventCount}`,
        name: "user.updated",
        cursor: expect.any(String),
        data: { user: { name: `Ada ${eventCount}` } },
        _meta: { "io.modelcontextprotocol/subscriptionId": 7 },
      },
    });

    // Hanging up ends the subscription.
    await reader.cancel();
  });

  /** A stream of `user.updated` on its own app's token, confirmed. */
  async function ownStream() {
    const app = await mcpAccessToken(cookie, { scope: "people.read" });

    const { next } = streamMessages(
      await mcp(
        "events/stream",
        { name: "user.updated", cursor: null },
        { bearer: app.accessToken }
      )
    );

    expect(await next()).toMatchObject({
      method: "notifications/events/active",
    });

    return { clientId: app.clientId, accessToken: app.accessToken, next };
  }

  const terminated = {
    method: "notifications/events/terminated",
    params: { error: { code: -32_024, data: { reason: "Access revoked" } } },
  };

  it("ends a stream at once when the person disconnects the app", async () => {
    const { clientId, next } = await ownStream();

    const disconnected = await worker.fetch(
      new Request(
        `${origin}/api/auth/connected-apps/${encodeURIComponent(clientId)}`,
        { method: "DELETE", headers: { cookie, origin } }
      )
    );

    expect(disconnected.status).toBe(200);
    expect(await next()).toMatchObject(terminated);
  });

  it("ends a stream at once when the app revokes the token it opened it with", async () => {
    const { clientId, accessToken, next } = await ownStream();

    const revoked = await worker.fetch(
      new Request(`${MCP_TEST_ORIGIN}/oauth/revoke`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: accessToken, client_id: clientId }),
      })
    );

    expect(revoked.status).toBe(200);
    expect(await next()).toMatchObject(terminated);
  });

  it("ends a stream at once when the person takes the event's permission back", async () => {
    const { clientId, next } = await ownStream();

    // Signing in again, the person allows a new permission and unchecks the one the stream needs.
    const authorize = new URL(`${MCP_TEST_ORIGIN}/oauth/authorize`);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: MCP_TEST_REDIRECT,
      code_challenge: (await pkcePair()).challenge,
      code_challenge_method: "S256",
      resource: `${MCP_TEST_ORIGIN}/mcp`,
      scope: "people.read admin.people",
    }).toString();

    const consent = (
      await worker.fetch(
        new Request(authorize, { headers: { cookie }, redirect: "manual" })
      )
    ).headers
      .get("location")
      ?.match(/\/oidc\/consent\/([^/?#]+)/u)?.[1];

    const approved = await approveConsent(
      cookie,
      required(consent, "asking for a new permission shows the consent screen"),
      { scopes: ["admin.people"] }
    );

    expect(approved.status).toBe(200);
    expect(await next()).toMatchObject(terminated);
  });
});

describe("MCP event webhooks", () => {
  const url = "https://hooks.example.test/mcp-events";

  /** What the endpoint received: verification challenges answered, the rest recorded. */
  function endpoint(answer: (body: JsonObject) => Response) {
    const received: { body: string; headers: Headers }[] = [];

    internet.handle(async (request) => {
      if (!request.url.startsWith("https://hooks.example.test/")) {
        return undefined;
      }

      const body = await request.text();
      received.push({ body, headers: request.headers });

      const parsed = jsonObjectSchema.parse(JSON.parse(body));

      if (parsed.type === "verification") {
        return Response.json({ challenge: parsed.challenge });
      }

      return answer(parsed);
    });

    return received;
  }

  function subscribe(params: JsonObject = {}) {
    return call("events/subscribe", {
      name: "user.updated",
      delivery: { mode: "webhook", url, secret },
      cursor: null,
      ...params,
    });
  }

  /** Verifies a POST as a Standard Webhooks receiver would; its body. */
  function verified(post: { body: string; headers: Headers }) {
    return z
      .record(z.string(), z.unknown())
      .parse(
        new Webhook(secret).verify(
          post.body,
          Object.fromEntries(post.headers.entries())
        )
      );
  }

  it("verifies the endpoint, then delivers signed events", async () => {
    const received = endpoint(() => new Response(null, { status: 204 }));

    const created = subscribeResult.parse((await subscribe()).result);

    expect(created.id).toMatch(/^sub_/u);
    expect(created.truncated).toBe(false);
    expect(
      new Date(created.refreshBefore).getTime() - Date.now()
    ).toBeGreaterThan(55 * 60 * 1000);

    const [challenge] = received.splice(0);

    expect(verified(required(challenge, "a challenge"))).toMatchObject({
      type: "verification",
      challenge: expect.any(String),
    });
    expect(challenge?.headers.get("x-mcp-subscription-id")).toBe(created.id);

    const pumps = (await userUpdated()).sent;
    const deliveries = await drain(pumps, "event-pump");

    await drain(deliveries, "event-deliver");

    const [delivery] = received;

    expect(verified(required(delivery, "a delivery"))).toEqual({
      eventId: `evt_events_${eventCount}`,
      name: "user.updated",
      timestamp: expect.any(String),
      cursor: expect.any(String),
      data: {
        user: expect.objectContaining({ name: `Ada ${eventCount}` }),
      },
    });
    expect(delivery?.headers.get("x-mcp-subscription-id")).toBe(created.id);

    // Subscribing again refreshes it, and reports how delivery goes.
    const refreshed = subscribeResult.parse((await subscribe()).result);

    expect(refreshed).toMatchObject({
      id: created.id,
      deliveryStatus: { active: true, lastError: null },
    });
    expect(refreshed.deliveryStatus?.lastDeliveryAt).not.toBeNull();
  });

  it("verifies a new URL for two subscribes side by side", async () => {
    endpoint(() => new Response(null, { status: 200 }));

    const fresh = {
      mode: "webhook",
      url: "https://hooks.example.test/side-by-side",
      secret,
    };

    const answers = await Promise.all(
      ["user.updated", "user.joined"].map((name) =>
        subscribe({ name, delivery: fresh })
      )
    );

    expect(answers.map((answer) => answer.error)).toEqual([
      undefined,
      undefined,
    ]);

    await env.DB.prepare(
      "DELETE FROM event_subscriptions WHERE url = 'https://hooks.example.test/side-by-side'"
    ).run();
  });

  it("refuses an endpoint that does not echo the challenge, an http URL and a weak secret", async () => {
    let challenges = 0;

    internet.handle((request) => {
      if (request.url !== "https://hooks.example.test/deaf") return undefined;
      challenges += 1;

      return Response.json({ ok: true });
    });

    const deaf = () =>
      subscribe({
        delivery: {
          mode: "webhook",
          url: "https://hooks.example.test/deaf",
          secret,
        },
      });

    expect((await deaf()).error).toMatchObject({
      code: -32_027,
      data: { reason: "challenge_failed" },
    });

    // Trying again at once is refused without another POST to the URL.
    expect((await deaf()).error).toMatchObject({
      code: -32_027,
      data: { reason: "challenge_failed" },
    });
    expect(challenges).toBe(1);

    expect(
      (
        await subscribe({
          delivery: {
            mode: "webhook",
            url: "http://hooks.example.test/",
            secret,
          },
        })
      ).error?.code
    ).toBe(-32_602);
    expect(
      (
        await subscribe({
          delivery: { mode: "webhook", url, secret: "whsec_c2hvcnQ=" },
        })
      ).error?.code
    ).toBe(-32_602);
  });

  it("retries a failing endpoint, and drops a delivery it answers 410 or redirects", async () => {
    let status = 503;
    endpoint(() => new Response(null, { status }));
    expect((await subscribe()).error).toBeUndefined();

    const deliveries = await drain((await userUpdated()).sent, "event-pump");
    const job = deliveries.find((sent) => sent.type === "event-deliver");
    const failed = await consume({ body: job, attempts: 1 });

    expect(failed.outcomes).toEqual([{ ack: false, retry: true }]);
    expect(
      subscribeResult.parse((await subscribe()).result).deliveryStatus
    ).toMatchObject({ lastError: "http_5xx" });

    status = 410;
    const gone = await consume({ body: job, attempts: 2 });

    expect(gone.outcomes).toEqual([{ ack: true, retry: false }]);
    expect(
      await env.DB.prepare("SELECT status FROM event_deliveries WHERE id = ?")
        .bind(z.object({ deliveryId: z.string() }).parse(job).deliveryId)
        .all()
    ).toMatchObject({ results: [{ status: "failed" }] });

    // A redirect is never followed, so it is not retried either.
    status = 308;
    const next = await drain((await userUpdated()).sent, "event-pump");
    const redirected = next.find((sent) => sent.type === "event-deliver");

    expect((await consume({ body: redirected, attempts: 1 })).outcomes).toEqual(
      [{ ack: true, retry: false }]
    );
    expect(
      subscribeResult.parse((await subscribe()).result).deliveryStatus
    ).toMatchObject({ lastError: "http_4xx" });
  });

  it("ends a subscription whose stored arguments the event no longer takes", async () => {
    const received = endpoint(() => new Response(null, { status: 200 }));
    const created = subscribeResult.parse((await subscribe()).result);

    // As if the event's inputSchema had changed since it was stored.
    await env.DB.prepare(
      "UPDATE event_subscriptions SET arguments = ? WHERE id = ?"
    )
      .bind(JSON.stringify(["no longer an object"]), created.id)
      .run();

    const pumped = await drain((await userUpdated()).sent, "event-pump");
    received.length = 0;
    await drain(pumped, "event-deliver");

    expect(received.map(verified)).toEqual([
      {
        type: "terminated",
        error: {
          code: -32_026,
          message: "Unsupported",
          data: { feature: "inputSchema", reason: "schema_changed" },
        },
      },
    ]);
  });

  it("unsubscribes, and holds a person to twenty subscriptions", async () => {
    endpoint(() => new Response(null, { status: 200 }));

    expect(
      (
        await call("events/unsubscribe", {
          name: "user.updated",
          delivery: { url },
        })
      ).result
    ).toMatchObject({ resultType: "complete" });
    expect(
      (
        await call("events/unsubscribe", {
          name: "user.updated",
          delivery: { url },
        })
      ).error
    ).toMatchObject({ code: -32_023, data: { kind: "subscription" } });

    for (let index = 0; index < 20; index += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one subscription after another, like a client
      const created = await subscribe({
        delivery: {
          mode: "webhook",
          url: `https://hooks.example.test/n${index}`,
          secret,
        },
      });

      expect(created.error).toBeUndefined();
    }

    expect((await subscribe()).error).toMatchObject({
      code: -32_025,
      data: { limit: "subscriptions", max: 20 },
    });

    await env.DB.prepare(
      "DELETE FROM event_subscriptions WHERE url LIKE 'https://hooks.example.test/n%'"
    ).run();
  });

  it("keys a subscription by what its arguments mean, and holds the limit against subscribes side by side", async () => {
    endpoint(() => new Response(null, { status: 200 }));

    const first = subscribeResult.parse(
      (await subscribe({ arguments: {} })).result
    );

    // A key user.updated doesn't take changes nothing: the same subscription.
    const again = subscribeResult.parse(
      (await subscribe({ arguments: { unknown: true } })).result
    );

    expect(again.id).toBe(first.id);
    expect(
      (
        await call("events/unsubscribe", {
          name: "user.updated",
          arguments: { other: 1 },
          delivery: { url },
        })
      ).result
    ).toMatchObject({ resultType: "complete" });

    const hook = (index: number) => ({
      delivery: {
        mode: "webhook",
        url: `https://hooks.example.test/p${index}`,
        secret,
      },
    });

    // The tests before challenged URLs enough to meet the hourly cap.
    await env.DB.prepare("DELETE FROM event_endpoint_verifications").run();

    const held = await env.DB.prepare(
      "SELECT count(*) AS count FROM event_subscriptions WHERE terminated_at IS NULL"
    ).first<{ count: number }>();

    // Two short of the limit, then four at once: only two may go in.
    for (let index = held?.count ?? 0; index < 18; index += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one subscription after another, like a client
      expect((await subscribe(hook(index))).error).toBeUndefined();
    }

    const sideBySide = await Promise.all(
      [18, 19, 20, 21].map((index) => subscribe(hook(index)))
    );

    const live = await env.DB.prepare(
      "SELECT count(*) AS count FROM event_subscriptions WHERE terminated_at IS NULL"
    ).first<{ count: number }>();

    expect(live?.count).toBeLessThanOrEqual(20);
    expect(
      sideBySide.filter((answer) => answer.error?.code === -32_025).length
    ).toBeGreaterThanOrEqual(2);

    await env.DB.prepare(
      "DELETE FROM event_subscriptions WHERE url LIKE 'https://hooks.example.test/p%'"
    ).run();
  });

  it("ends the subscription with a terminated envelope when access is revoked", async () => {
    const received = endpoint(() => new Response(null, { status: 200 }));
    const created = subscribeResult.parse((await subscribe()).result);

    // The person disconnects the app.
    await env.DB.prepare("DELETE FROM oidc_grants").run();

    const pumped = await drain((await userUpdated()).sent, "event-pump");
    received.length = 0;
    await drain(pumped, "event-deliver");

    expect(received.map(verified)).toEqual([
      {
        type: "terminated",
        error: {
          code: -32_024,
          message: "Forbidden",
          data: { reason: "Access revoked" },
        },
      },
    ]);
    expect(received[0]?.headers.get("x-mcp-subscription-id")).toBe(created.id);
    expect((await subscribe()).error?.code).toBe(-32_024);
  });
});
