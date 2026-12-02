import { z } from "zod";

import { PEOPLE_READ_SCOPE } from "../../shared/oidc";
import { isMailboxEvent, workspaceModules } from "../modules";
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

/** An address as core's `mailbox.*` events give it to MCP clients. */
const mailboxPayload = z.object({
  mailbox: z.object({
    id: z.string(),
    address: z.string(),
    displayName: z.string(),
    kind: z.enum(["personal", "shared"]),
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

/** A `mailbox.*` event's payload, from the address its webhook payload carries. */
const mailboxEvent = (description: string) =>
  mcpEvent({
    description,
    scope: PEOPLE_READ_SCOPE,
    permissions: ["manage_people", "manage_teams"],
    arguments: noArguments,
    payload: mailboxPayload,
    data: (_env, source) =>
      Promise.resolve(
        source.kind === "data"
          ? (mailboxPayload.safeParse(source.data).data ?? null)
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
  "mailbox.created": mailboxEvent("A personal or shared address was created."),
  "mailbox.updated": mailboxEvent(
    "An address's display name or shared membership changed."
  ),
  "mailbox.deleted": mailboxEvent("An address was deleted for good."),
} satisfies Record<string, McpEventDefinition>;

/** Which mailboxes a mailbox event's subscription covers; all the person can open when left out. */
const mailboxesArgument = z
  .array(z.string().min(1))
  .min(1)
  .max(100)
  .optional()
  .describe(
    "Mailbox ids to listen to (list_mailboxes). Defaults to every mailbox you can open, including ones shared with you later."
  );

/** Every event MCP clients may subscribe to: the modules', then core's. */
export function offeredEvents() {
  const definitions = [
    ...workspaceModules().flatMap((module) =>
      Object.entries(module.mcpEvents ?? {})
    ),
    ...Object.entries(coreMcpEvents),
  ];

  return definitions.map(([name, definition]) => {
    const aboutMailbox = isMailboxEvent(name);

    return {
      ...definition,
      name,
      /** Whether it is about a mailbox's mail, which only people who can open the mailbox get. */
      mailboxEvent: aboutMailbox,
      /** `arguments`, with `mailboxes` for a mailbox event. */
      subscriptionArguments: aboutMailbox
        ? definition.arguments.extend({ mailboxes: mailboxesArgument })
        : definition.arguments,
    };
  });
}

/** An event MCP clients may subscribe to, with the arguments a subscription takes. */
export type OfferedEvent = ReturnType<typeof offeredEvents>[number];

export function offeredEvent(name: string) {
  return offeredEvents().find((event) => event.name === name);
}
