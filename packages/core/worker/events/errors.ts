import type { JsonObject } from "../lib/json";

/** The MCP error codes the Events extension answers with, by name. */
export const eventErrorCodes = {
  InvalidParams: -32_602,
  NotFound: -32_023,
  Forbidden: -32_024,
  ResourceExhausted: -32_025,
  Unsupported: -32_026,
  CallbackEndpointError: -32_027,
} as const;

export type EventErrorName = keyof typeof eventErrorCodes;

/** An error as a `terminated` notification or envelope carries it. */
export type EventErrorJson = {
  code: number;
  message: string;
  data?: JsonObject;
};

/**
 * A refused `events/*` request, or the reason a subscription ended: the
 * MCP server answers it as a JSON-RPC error, a stream or webhook sends it
 * in a `terminated` notification. `message` is the error's name.
 */
export class EventError extends Error {
  readonly code: number;

  constructor(
    readonly errorName: EventErrorName,
    readonly data?: Record<string, string | number>
  ) {
    super(errorName);
    this.name = "EventError";
    this.code = eventErrorCodes[errorName];
  }

  /** The `error` member of a `terminated` notification or envelope. */
  toJson() {
    const error: EventErrorJson = {
      code: this.code,
      message: this.errorName,
    };

    if (this.data) error.data = this.data;

    return error;
  }
}

/** Why access to an event ended, for `terminated`. */
export const accessRevoked = () =>
  new EventError("Forbidden", { reason: "Access revoked" });
