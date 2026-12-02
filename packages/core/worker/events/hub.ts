import { DurableObject } from "cloudflare:workers";

/** The one hub every push stream listens to. */
const HUB_NAME = "events";

/**
 * What the hub tells the streams: the journal has a new event, or someone
 * may have lost access to events.
 */
type HubMessage = "journaled" | "access";

const RESERVED_CLOSE_CODES = new Set([1005, 1006, 1015]);

/**
 * Wakes the MCP clients' push streams (`events/stream`) when an event is
 * journaled, and when access may have narrowed. Each stream holds a
 * WebSocket to it, which hibernates between messages: woken, a stream
 * reads the journal from its own cursor, or checks that its person may
 * still read the event.
 */
export class EventHub extends DurableObject<Env> {
  override fetch(request: Request) {
    if (request.headers.get("upgrade") !== "websocket") {
      return new Response("Expected a WebSocket", { status: 426 });
    }

    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);

    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** Tells every listening stream. */
  poke(message: HubMessage) {
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(message);
      } catch {
        // Closing: its stream has gone.
      }
    }
  }

  override webSocketClose(socket: WebSocket, code: number, reason: string) {
    // 1005, 1006 and 1015 only report how a connection ended; close() refuses them.
    socket.close(RESERVED_CLOSE_CODES.has(code) ? 1000 : code, reason);
  }

  override webSocketError(socket: WebSocket) {
    socket.close(1011, "Event hub connection failed");
  }
}

function hub(env: Env) {
  return env.EVENT_HUB.get(env.EVENT_HUB.idFromName(HUB_NAME));
}

async function poke(env: Env, message: HubMessage) {
  try {
    await hub(env).poke(message);
  } catch (error) {
    console.error("Could not wake the MCP event streams", error);
  }
}

/** Wakes the push streams; after a failure they get the event with the next one. */
export function pokeEventHub(env: Env) {
  return poke(env, "journaled");
}

/**
 * Has the push streams check now that their person may still read their
 * event, after a change that may narrow it was stored. After a failure,
 * they find out at their next periodic check.
 */
export function pokeEventAccess(env: Env) {
  return poke(env, "access");
}

/**
 * Listens to the hub: `onJournaled` runs whenever an event is journaled,
 * `onAccess` when access may have narrowed. Returns the socket, which the
 * stream closes when it ends.
 */
export async function listenToEventHub(
  env: Env,
  handlers: { onJournaled: () => void; onAccess: () => void }
) {
  const response = await hub(env).fetch("https://event-hub/", {
    headers: { upgrade: "websocket" },
  });

  const socket = response.webSocket;

  if (!socket) throw new Error("The event hub did not accept a WebSocket");
  socket.accept();
  socket.addEventListener("message", (message) => {
    if (message.data === "access") handlers.onAccess();
    else handlers.onJournaled();
  });

  return socket;
}
