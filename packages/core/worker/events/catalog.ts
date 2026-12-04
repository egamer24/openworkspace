import { z } from "zod";

import { PEOPLE_READ_SCOPE } from "../../shared/oidc";
import { eventResource, workspaceModules } from "../modules";
import type { InstalledResource } from "../modules";
import { mcpEvent } from "./definition";
import type { McpEventDefinition } from "./definition";

/** A person as core's `user.*` events give them to MCP clients. */
const userPayload = z.object({
  user: z.object({
    id: z.string(),
    name: z.string(),
    email: z.string().nullable(),
    role: z.enum(["admin", "member"]),
    status: z.string(),
  }),
});

const noArguments = z.object({});

/** A `user.*` event's payload, from the person its webhook payload carries. */
const userEvent = (description: string) =>
  mcpEvent({
    description,
    scope: PEOPLE_READ_SCOPE,
    permissions: ["manage_people"],
    arguments: noArguments,
    payload: userPayload,
    data: (_env, source) =>
      Promise.resolve(
        source.kind === "data"
          ? (userPayload.safeParse(source.data).data ?? null)
          : null
      ),
  });

/** Core's events, as MCP clients subscribe to them. */
const coreMcpEvents = {
  "user.joined": userEvent("An invited person finished registering."),
  "user.updated": userEvent(
    "An administrator changed a person's name, role or account status."
  ),
  "user.deleted": userEvent("A disabled person was deleted for good."),
} satisfies Record<string, McpEventDefinition>;

/** Which of a resource's ids an event's subscription covers; all the person can open when left out. */
const resourceArgument = (resource: InstalledResource) =>
  z
    .array(z.string().min(1))
    .min(1)
    .max(100)
    .optional()
    .describe(resource.argument.description);

/** Every event MCP clients may subscribe to: the modules', then core's. */
export function offeredEvents() {
  const definitions = [
    ...workspaceModules().flatMap((module) =>
      Object.entries(module.mcpEvents ?? {})
    ),
    ...Object.entries(coreMcpEvents),
  ];

  return definitions.map(([name, definition]) => {
    const resource = eventResource(name);

    return {
      ...definition,
      name,
      /** What it is about (a mailbox), which only people who can open that get it. */
      resource,
      /** `arguments`, with the resource's (e.g. `mailboxes`) for an event about one. */
      subscriptionArguments: resource
        ? definition.arguments.extend({
            [resource.argument.name]: resourceArgument(resource),
          })
        : definition.arguments,
    };
  });
}

/** An event MCP clients may subscribe to, with the arguments a subscription takes. */
export type OfferedEvent = ReturnType<typeof offeredEvents>[number];

export function offeredEvent(name: string) {
  return offeredEvents().find((event) => event.name === name);
}
