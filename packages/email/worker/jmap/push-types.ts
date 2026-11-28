import { z } from "zod";

/**
 * The data types JMAP pushes for a mailbox account, apart from push.ts so
 * the event stream does not load the Web Push sender.
 */

/** Data types whose state a mailbox account reports; one state covers them all (EmailDelivery moves only with new mail). */
export const JMAP_PUSH_TYPES = [
  "Email",
  "Mailbox",
  "Thread",
  "EmailDelivery",
] as const;

type JmapPushType = (typeof JMAP_PUSH_TYPES)[number];

/** RFC 8620 §7.1: what changed, per account and data type. */
export type StateChange = {
  "@type": "StateChange";
  changed: Record<string, Partial<Record<JmapPushType, string>>>;
};

/** A mailbox's move to a new JMAP state, as it tells its streams and push. */
export const jmapStateMessage = z.object({
  state: z.string().min(1),
  /** New mail arrived (RFC 8621 §1.5: only that moves EmailDelivery). */
  delivered: z.boolean(),
});

export type JmapStateMessage = z.infer<typeof jmapStateMessage>;

/** `jmapStateMessage` as a mailbox's socket sends it: JSON text. */
export const jmapStateSocketMessage = z
  .string()
  .transform((text, context) => {
    try {
      return JSON.parse(text);
    } catch {
      context.addIssue({ code: "custom", message: "Not JSON" });

      return z.NEVER;
    }
  })
  .pipe(jmapStateMessage);

export function stateChange(changed: Record<string, JmapStateMessage>) {
  return {
    "@type": "StateChange",
    changed: Object.fromEntries(
      Object.entries(changed).map(([accountId, { state, delivered }]) => {
        const types: Partial<Record<JmapPushType, string>> = {
          Email: state,
          Mailbox: state,
          Thread: state,
        };

        if (delivered) types.EmailDelivery = state;

        return [accountId, types];
      })
    ),
  } satisfies StateChange;
}

const pushTypeNames: ReadonlySet<string> = new Set(JMAP_PUSH_TYPES);

/** Whether a client that asked for `types` (null: all) wants mail changes. */
export function wantsMailChanges(types: readonly string[] | null) {
  return !types || types.some((type) => pushTypeNames.has(type));
}
