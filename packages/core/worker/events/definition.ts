import type { z } from "zod";

import type { WebhookEventSource } from "../db/json";
import { jsonObjectSchema } from "../lib/json";
import type { JsonObject } from "../lib/json";

/**
 * A webhook event as MCP clients subscribe to it (the MCP Events extension,
 * docs/mcp-and-jmap.md#events). Core offers its own events this way, and a module
 * its own (`WorkspaceModule.mcpEvents`), each made with `mcpEvent`.
 */
export type McpEventDefinition = {
  /** What `events/list` tells the agent the event is. */
  description: string;
  /** The OAuth scope a client needs, e.g. "mail.read". */
  scope: string;
  /** Permissions the person needs one of (administrators hold them all); none for an empty list. */
  permissions: readonly string[];
  /**
   * What a subscription may narrow the event by. An event about a
   * resource (`WebhookEventDeclaration.resource`) also takes the resource's
   * argument (e.g. `mailboxes`), which core adds and checks.
   */
  arguments: z.ZodObject;
  /** The shape of `data`. */
  payload: z.ZodObject;
  /** `data` for the event's webhook source, journaled once; null leaves the event out. */
  data: (env: Env, source: WebhookEventSource) => Promise<JsonObject | null>;
  /** Whether a subscription with these arguments gets an event with this `data`. */
  matches: (data: JsonObject, args: JsonObject) => boolean;
};

/**
 * An MCP event definition, typed by its arguments and payload. `data` is
 * what every delivery carries and the journal keeps for a week: enough to
 * tell what happened (ids, a sender, a subject), not the content, which an
 * agent reads with tools.
 */
export function mcpEvent<
  Arguments extends z.ZodObject,
  Payload extends z.ZodObject,
>(definition: {
  description: string;
  scope: string;
  permissions?: readonly string[];
  arguments: Arguments;
  payload: Payload;
  data: (
    env: Env,
    source: WebhookEventSource
  ) => Promise<z.input<Payload> | null>;
  matches?: (data: z.output<Payload>, args: z.output<Arguments>) => boolean;
}) {
  const { matches } = definition;

  const erased: McpEventDefinition = {
    description: definition.description,
    scope: definition.scope,
    permissions: definition.permissions ?? [],
    arguments: definition.arguments,
    payload: definition.payload,
    async data(env, source) {
      const data = await definition.data(env, source);

      return data === null
        ? null
        : jsonObjectSchema.parse(definition.payload.parse(data));
    },
    // A row journaled before an upgrade changed the payload, or arguments
    // stored before it changed theirs, match nothing rather than throw: the
    // scan moves past the row instead of failing on it every time.
    matches: matches
      ? (data, args) => {
          const payload = definition.payload.safeParse(data);
          const parsed = definition.arguments.safeParse(args);

          return (
            payload.success &&
            parsed.success &&
            matches(payload.data, parsed.data)
          );
        }
      : () => true,
  };

  return erased;
}
