import { z } from "zod";

import { eventResource, workspaceWebhookEvents } from "../modules";

const webhookUrlSchema = z
  .url()
  .max(2048)
  .transform((value, context) => {
    const url = new URL(value);

    if (url.protocol !== "https:") {
      context.addIssue({
        code: "custom",
        message: "Webhook URL must use HTTPS",
      });

      return z.NEVER;
    }

    if (url.username || url.password || url.hash) {
      context.addIssue({
        code: "custom",
        message: "Webhook URL cannot contain credentials or a fragment",
      });

      return z.NEVER;
    }

    return url.toString();
  });

const webhookEventsSchema = z
  .array(
    z
      .string()
      .refine(
        (event) => event in workspaceWebhookEvents(),
        "This workspace does not send this event"
      )
  )
  .min(1, "Choose at least one event")
  .refine(
    (events) => new Set(events).size === events.length,
    "Events must be unique"
  );

const webhookFields = {
  name: z.string().trim().min(2).max(80),
  url: webhookUrlSchema,
  events: webhookEventsSchema,
  /**
   * The resources (e.g. mailboxes) its events about them are delivered
   * for: required with such events, and only ones the person saving the
   * endpoint can open (administrators: any). Delivered only while that
   * stays so.
   */
  resourceIds: z
    .array(z.string().min(1))
    .max(100)
    .refine((ids) => new Set(ids).size === ids.length, "Choose each one once"),
  enabled: z.boolean(),
};

export const webhookChangesSchema = z
  .object(webhookFields)
  .partial()
  .strict()
  .refine(
    (changes) => Object.keys(changes).length > 0,
    "Choose a setting to update"
  );

export const webhookEndpointInputSchema = z
  .object({
    ...webhookFields,
    resourceIds: webhookFields.resourceIds.default([]),
  })
  .superRefine((input, context) => {
    const about = input.events.some((event) => eventResource(event));

    if (about && !input.resourceIds.length) {
      context.addIssue({
        code: "custom",
        path: ["resourceIds"],
        message: "Choose what its events are about, such as mailboxes",
      });
    }

    if (!about && input.resourceIds.length) {
      context.addIssue({
        code: "custom",
        path: ["resourceIds"],
        message: "None of its events is about these",
      });
    }
  });

export type WebhookEndpointInput = z.infer<typeof webhookEndpointInputSchema>;
