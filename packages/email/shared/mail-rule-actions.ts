import { z } from "zod";

export const ruleActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("moveToFolder"),
    folderId: z.string().min(1).max(200),
  }),
  z.object({ type: z.literal("archive") }),
  z.object({ type: z.literal("trash") }),
  z.object({ type: z.literal("spam") }),
  z.object({ type: z.literal("notSpam") }),
  z.object({ type: z.literal("markRead") }),
]);

export type RuleAction = z.infer<typeof ruleActionSchema>;

function isDestination(type: RuleAction["type"]) {
  return (
    type === "moveToFolder" ||
    type === "archive" ||
    type === "trash" ||
    type === "spam"
  );
}

export function ruleActionConflict(
  type: RuleAction["type"],
  others: readonly RuleAction[]
) {
  if (others.some((action) => action.type === type)) {
    return "Each action can appear once";
  }

  if (
    isDestination(type) &&
    others.some((action) => isDestination(action.type))
  ) {
    return "Choose only one destination";
  }

  if (
    (type === "spam" && others.some((action) => action.type === "notSpam")) ||
    (type === "notSpam" && others.some((action) => action.type === "spam"))
  ) {
    return "Choose only one spam action";
  }
}
