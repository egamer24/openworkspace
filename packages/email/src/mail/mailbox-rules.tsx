import { zodResolver } from "@hookform/resolvers/zod";
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  FieldError,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  PlaceholderFrame,
  Skeleton,
  Switch,
  responseJson,
  useDelayedPending,
} from "@open-workspace/core/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  FlaskConical,
  LoaderCircle,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { useState } from "react";
import { useFieldArray, useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { ruleActionConflict } from "../../shared/mail-rule-actions";
import { mailApi } from "../lib/mail-api";
import { mailboxRulesQuery } from "./mail-queries";
import type {
  MailFolder,
  MailRule,
  MailRuleInput,
  MessageDetail,
} from "./types";
import { useFolders } from "./use-mail-data";

type Condition = MailRuleInput["conditions"][number];

type Action = MailRuleInput["actions"][number];

const conditionLabels: Record<Condition["type"], string> = {
  from: "From",
  recipient: "To or Cc",
  subject: "Subject",
  listId: "Mailing list",
  hasAttachment: "Has attachment",
};

const actionLabels: Record<Action["type"], string> = {
  moveToFolder: "Move to folder",
  archive: "Archive",
  trash: "Move to Trash",
  spam: "Move to Spam",
  markRead: "Mark as read",
  notSpam: "Never send to Spam",
};

const opLabels = {
  contains: "contains",
  equals: "is",
  domain: "domain is",
  exists: "exists",
} as const;

type Comparison = Exclude<Condition, { type: "hasAttachment" }>;

function comparisonOptions(condition: Comparison) {
  const { type } = condition;
  const value = "value" in condition ? condition.value : "";

  if (type === "listId") {
    return [
      { type, op: "exists" },
      { type, op: "contains", value },
    ] satisfies Comparison[];
  }

  const options: Comparison[] = [
    { type, op: "contains", value },
    { type, op: "equals", value },
  ];

  if (type === "from") options.push({ type, op: "domain", value });

  return options;
}

function defaultCondition(type: Condition["type"]) {
  switch (type) {
    case "from":
    case "recipient":
    case "subject": {
      return { type, op: "contains", value: "" } satisfies Condition;
    }

    case "listId": {
      return { type, op: "exists" } satisfies Condition;
    }

    default: {
      return { type: "hasAttachment" } satisfies Condition;
    }
  }
}

function defaultAction(type: Action["type"], folders: MailFolder[]) {
  return type === "moveToFolder"
    ? ({ type, folderId: folders[0]?.id ?? "" } satisfies Action)
    : ({ type } satisfies Action);
}

function placeholder(condition: Condition) {
  if (condition.type === "subject") return "invoice";

  if (condition.type === "listId") return "news.example.com";

  if ("op" in condition && condition.op === "domain") return "example.com";

  if ("op" in condition && condition.op === "equals") {
    return "name@example.com";
  }

  return condition.type === "from" ? "@example.com" : "billing@";
}

/** A condition that compares against text the person has to type. */
function needsValue(
  condition: Condition
): condition is Extract<Condition, { value: string }> {
  return "op" in condition && condition.op !== "exists";
}

function describeCondition(condition: Condition) {
  if (condition.type === "hasAttachment") return "it has an attachment";

  if (condition.type === "listId" && condition.op === "exists") {
    return "it comes from a mailing list";
  }

  const label = conditionLabels[condition.type].toLowerCase();

  return `${label} ${opLabels[condition.op]} “${condition.value ?? ""}”`;
}

function describeAction(action: Action, folders: MailFolder[]) {
  if (action.type === "moveToFolder") {
    const folder = folders.find((item) => item.id === action.folderId);

    return `move to ${folder?.name ?? "a deleted folder"}`;
  }

  return actionLabels[action.type].toLowerCase();
}

const valueErrors = {
  from: "Enter an address, part of one, or a domain",
  recipient: "Enter an address or part of one",
  subject: "Enter some text",
  listId: "Enter part of the list ID",
  hasAttachment: null,
};

/** A rule the person can save: named, each value typed, each folder picked. */
function ruleSchema(folders: MailFolder[]) {
  return z.custom<MailRuleInput>().superRefine((draft, context) => {
    if (!draft.name.trim()) {
      context.addIssue({
        code: "custom",
        path: ["name"],
        message: "Give the rule a name",
      });
    }

    for (const [index, condition] of draft.conditions.entries()) {
      const message = valueErrors[condition.type];

      if (message && needsValue(condition) && !condition.value?.trim()) {
        context.addIssue({
          code: "custom",
          path: ["conditions", index],
          message,
        });
      }
    }

    for (const [index, action] of draft.actions.entries()) {
      const message = ruleActionConflict(
        action.type,
        draft.actions.slice(0, index)
      );

      if (message) {
        context.addIssue({ code: "custom", path: ["actions", index], message });
      }

      if (
        action.type === "moveToFolder" &&
        !folders.some((folder) => folder.id === action.folderId)
      ) {
        context.addIssue({
          code: "custom",
          path: ["actions", index],
          message: "Pick a folder",
        });
      }
    }
  });
}

/** One of core's Selects over a fixed list of labelled options. */
function Choice<T extends string>({
  label,
  value,
  options,
  invalid,
  describedBy,
  placeholder: empty,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly (readonly [T, string])[];
  invalid?: boolean;
  describedBy?: string;
  placeholder?: string;
  onChange: (value: T) => void;
}) {
  const selected = options.find(([option]) => option === value);

  return (
    <Select
      value={value}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger
        size="sm"
        aria-label={label}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
      >
        <SelectValue>
          {selected ? (
            selected[1]
          ) : (
            <span className="text-muted-foreground">{empty}</span>
          )}
        </SelectValue>
      </SelectTrigger>
      <SelectContent align="start">
        {options.map(([option, text]) => (
          <SelectItem key={option} value={option}>
            {text}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const emptyRule: MailRuleInput = {
  name: "",
  match: "all",
  conditions: [{ type: "from", op: "contains", value: "" }],
  actions: [{ type: "archive" }],
  stopProcessing: false,
};

function ruleInput(rule: MailRule) {
  return {
    name: rule.name,
    match: rule.match,
    conditions: rule.conditions,
    actions: rule.actions,
    stopProcessing: rule.stopProcessing,
  } satisfies MailRuleInput;
}

/** A new rule for mail like this message: its sender, and its list if any. */
function filterDraft(message: MessageDetail) {
  const conditions: Condition[] = [
    { type: "from", op: "equals", value: message.fromAddress },
  ];

  if (message.listId) {
    conditions.push({ type: "listId", op: "contains", value: message.listId });
  }

  return {
    ...emptyRule,
    name: `Mail from ${message.listId ?? message.fromAddress}`,
    conditions,
  } satisfies MailRuleInput;
}

/** Rules tab: ordered deterministic rules for new mail, with an inline editor. */
export function MailboxRules({
  mailboxId,
  folders,
  active,
}: {
  mailboxId: string;
  folders: MailFolder[];
  active: boolean;
}) {
  const client = useQueryClient();
  const [editing, setEditing] = useState<MailRule | "new" | null>(null);
  const customFolders = folders.filter((folder) => folder.kind === "custom");
  const route = mailApi.api.mail.mailboxes[":id"].rules;
  const { queryKey } = mailboxRulesQuery(mailboxId);
  const rules = useQuery({ ...mailboxRulesQuery(mailboxId), enabled: active });
  const skeleton = useDelayedPending(rules.isLoading);

  const change = useMutation({
    mutationFn: async (
      operation:
        | { type: "toggle"; rule: MailRule; enabled: boolean }
        | { type: "delete"; rule: MailRule }
        | { type: "order"; ruleIds: string[] }
    ) => {
      if (operation.type === "toggle") {
        return responseJson(
          await route[":ruleId"].$patch({
            param: { id: mailboxId, ruleId: operation.rule.id },
            json: { enabled: operation.enabled },
          })
        );
      }

      if (operation.type === "delete") {
        return responseJson(
          await route[":ruleId"].$delete({
            param: { id: mailboxId, ruleId: operation.rule.id },
          })
        );
      }

      return responseJson(
        await route.order.$put({
          param: { id: mailboxId },
          json: { ruleIds: operation.ruleIds },
        })
      );
    },
    onError: (error) => toast.error(error.message),
    onSettled: () => client.invalidateQueries({ queryKey }),
  });

  if (editing) {
    return (
      <RuleEditor
        mailboxId={mailboxId}
        folders={customFolders}
        rule={editing === "new" ? null : editing}
        initial={editing === "new" ? emptyRule : ruleInput(editing)}
        onDone={() => setEditing(null)}
      />
    );
  }

  if (rules.isLoading || skeleton) {
    return (
      <PlaceholderFrame shown={skeleton}>
        <div className="space-y-2 py-2">
          <Skeleton className="h-12" />
          <Skeleton className="h-12" />
        </div>
      </PlaceholderFrame>
    );
  }

  if (rules.isError) {
    return (
      <p className="text-muted-foreground border-border/70 border-y py-4 text-sm">
        {rules.error.message}
      </p>
    );
  }

  const list = rules.data?.rules ?? [];
  const canEdit = rules.data?.canEdit ?? false;

  function move(index: number, direction: -1 | 1) {
    const ids = list.map((rule) => rule.id);
    const [moved] = ids.splice(index, 1);

    if (!moved) return;
    ids.splice(index + direction, 0, moved);
    change.mutate({ type: "order", ruleIds: ids });
  }

  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <p className="text-muted-foreground text-xs leading-relaxed">
          Rules run in order on each new message. A matching rule decides the
          folder instead of AI sorting; blocked senders still go to Spam.
          {canEdit || !rules.data
            ? null
            : " Only people who manage teams can change a shared inbox's rules."}
        </p>
        {canEdit ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setEditing("new")}
          >
            <Plus />
            New rule
          </Button>
        ) : null}
      </div>
      <div className="border-border/70 max-h-[min(23rem,50vh)] overflow-y-auto border-y">
        {list.length ? (
          <ol aria-label="Rules">
            {list.map((rule, index) => (
              <li
                key={rule.id}
                className="border-border/60 flex items-start gap-3 border-b px-2 py-2.5 last:border-b-0"
              >
                <Switch
                  className="mt-0.5"
                  checked={rule.enabled}
                  aria-label={`${rule.enabled ? "Turn off" : "Turn on"} ${rule.name}`}
                  disabled={!canEdit || change.isPending}
                  onCheckedChange={(enabled) =>
                    change.mutate({ type: "toggle", rule, enabled })
                  }
                />
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-2 text-sm font-medium">
                    <span className="truncate">{rule.name}</span>
                    {rule.folderDeleted ? (
                      <Badge variant="destructive">Folder deleted</Badge>
                    ) : null}
                    {rule.stopProcessing ? (
                      <Badge variant="outline">stops</Badge>
                    ) : null}
                  </p>
                  <p className="text-muted-foreground text-xs leading-relaxed">
                    If{" "}
                    {rule.conditions
                      .map(describeCondition)
                      .join(rule.match === "all" ? " and " : " or ")}
                    :{" "}
                    {rule.actions
                      .map((action) => describeAction(action, customFolders))
                      .join(", ")}
                    .
                  </p>
                </div>
                <div className="flex shrink-0 items-center" hidden={!canEdit}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Move ${rule.name} up`}
                    disabled={index === 0 || change.isPending}
                    onClick={() => move(index, -1)}
                  >
                    <ArrowUp />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Move ${rule.name} down`}
                    disabled={index === list.length - 1 || change.isPending}
                    onClick={() => move(index, 1)}
                  >
                    <ArrowDown />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Edit ${rule.name}`}
                    onClick={() => setEditing(rule)}
                  >
                    <Pencil />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Delete ${rule.name}`}
                    disabled={change.isPending}
                    onClick={() => change.mutate({ type: "delete", rule })}
                  >
                    <Trash2 />
                  </Button>
                </div>
              </li>
            ))}
          </ol>
        ) : (
          <div className="text-muted-foreground grid min-h-28 place-items-center px-6 text-center text-sm">
            No rules yet. Sort or mark read new mail by sender, recipient,
            subject or mailing list.
          </div>
        )}
      </div>
    </div>
  );
}

/** "Filter messages like this": the rule editor, filled in from a message. */
export function FilterMessagesDialog({
  mailboxId,
  message,
  open,
  onOpenChange,
}: {
  mailboxId: string;
  message: MessageDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const folders = (useFolders(mailboxId).data?.folders ?? []).filter(
    (folder) => folder.kind === "custom"
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent anchor="top" className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Filter messages like this</DialogTitle>
          <DialogDescription>
            A rule for new mail, shared with everyone who can access this
            mailbox.
          </DialogDescription>
        </DialogHeader>
        <RuleEditor
          mailboxId={mailboxId}
          folders={folders}
          rule={null}
          initial={filterDraft(message)}
          onDone={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}

function RuleEditor({
  mailboxId,
  folders,
  rule,
  initial,
  onDone,
}: {
  mailboxId: string;
  folders: MailFolder[];
  rule: MailRule | null;
  initial: MailRuleInput;
  onDone: () => void;
}) {
  const client = useQueryClient();
  const route = mailApi.api.mail.mailboxes[":id"].rules;
  const id = (field: string) => `rule-${mailboxId}-${field}`;

  // Errors show once the person tried to save or test, then follow edits.
  const {
    control,
    formState: { errors, isSubmitted },
    handleSubmit,
    register,
    setValue,
    trigger,
  } = useForm<MailRuleInput>({
    resolver: zodResolver(ruleSchema(folders)),
    defaultValues: initial,
  });

  const conditionRows = useFieldArray({ control, name: "conditions" });
  const actionRows = useFieldArray({ control, name: "actions" });

  const draft = useWatch({
    control,
    compute: (values: MailRuleInput) => ({ ...values }),
  });

  const { conditions, actions } = draft;

  const save = useMutation({
    mutationFn: async (input: MailRuleInput) =>
      rule
        ? responseJson(
            await route[":ruleId"].$put({
              param: { id: mailboxId, ruleId: rule.id },
              json: input,
            })
          )
        : responseJson(
            await route.$post({ param: { id: mailboxId }, json: input })
          ),
    onSuccess: async () => {
      toast.success(rule ? "Rule updated" : "Rule created");
      await client.invalidateQueries({
        queryKey: ["mailbox-rules", mailboxId],
      });
      onDone();
    },
    onError: (error) => toast.error(error.message),
  });

  const criteria = { match: draft.match, conditions };

  const test = useMutation({
    mutationFn: async (input: typeof criteria) =>
      responseJson(
        await route.test.$post({ param: { id: mailboxId }, json: input })
      ),
  });

  const showTestResult =
    (test.isSuccess || test.isError) &&
    JSON.stringify(test.variables) === JSON.stringify(criteria);

  // Shown errors follow edits.
  const edit = {
    shouldDirty: true,
    shouldValidate: isSubmitted || Object.keys(errors).length > 0,
  };

  const setCondition = (index: number, next: Condition) =>
    setValue(`conditions.${index}`, next, edit);

  const setAction = (index: number, next: Action) =>
    setValue(`actions.${index}`, next, edit);

  function actionOptions(index?: number) {
    const others = actions.filter((_, i) => i !== index);

    return Object.entries(actionLabels).flatMap(([value, label]) => {
      // SAFETY: actionLabels' keys are the action types.
      const type = value as Action["type"];

      return (index !== undefined && type === actions[index]?.type) ||
        (!ruleActionConflict(type, others) &&
          (type !== "moveToFolder" || folders.length))
        ? [[type, label] as const]
        : [];
    });
  }

  const unusedAction = actionOptions()[0]?.[0];

  const submit = handleSubmit((input) => save.mutate(input));

  async function runTest() {
    if (await trigger("conditions")) test.mutate(structuredClone(criteria));
  }

  return (
    <form className="space-y-4" noValidate onSubmit={submit}>
      <div className="space-y-1.5">
        <Label htmlFor={id("name")}>Name</Label>
        <Input
          id={id("name")}
          maxLength={120}
          placeholder="Receipts to Archive"
          aria-invalid={Boolean(errors.name) || undefined}
          aria-describedby={errors.name ? id("name-error") : undefined}
          {...register("name")}
        />
        <FieldError id={id("name-error")} errors={[errors.name]} />
      </div>

      <fieldset className="space-y-2">
        <legend className="mb-2 flex items-center gap-2 text-sm">
          When
          <Choice
            label="Match"
            value={draft.match ?? "all"}
            options={
              [
                ["all", "all"],
                ["any", "any"],
              ] as const
            }
            onChange={(match) => setValue("match", match, edit)}
          />
          of these are true:
        </legend>
        {conditionRows.fields.map((row, index) => {
          const condition = conditions[index];

          if (!condition) return null;

          const comparisons =
            "op" in condition ? comparisonOptions(condition) : [];

          const error = errors.conditions?.[index]?.message ?? null;
          const errorId = id(`condition-${index}-error`);

          return (
            <div key={row.id} className="flex flex-wrap items-center gap-2">
              <Choice
                label="Condition"
                value={condition.type}
                options={Object.entries(conditionLabels).map(
                  ([type, label]) =>
                    // SAFETY: conditionLabels' keys are the condition types.
                    [type as Condition["type"], label] as const
                )}
                onChange={(type) => setCondition(index, defaultCondition(type))}
              />
              {"op" in condition ? (
                <Choice
                  label="Comparison"
                  value={condition.op}
                  options={comparisons.map(
                    ({ op }) => [op, opLabels[op]] as const
                  )}
                  onChange={(op) => {
                    const selected = comparisons.find(
                      (option) => option.op === op
                    );

                    if (selected) setCondition(index, selected);
                  }}
                />
              ) : null}
              {needsValue(condition) ? (
                <Input
                  aria-label="Value"
                  className="h-8 min-w-40 flex-1"
                  maxLength={320}
                  placeholder={placeholder(condition)}
                  value={condition.value ?? ""}
                  aria-invalid={Boolean(error) || undefined}
                  aria-describedby={error ? errorId : undefined}
                  onChange={(event) =>
                    setCondition(index, {
                      ...condition,
                      value: event.target.value,
                    })
                  }
                />
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Remove condition"
                disabled={conditionRows.fields.length === 1}
                onClick={() => conditionRows.remove(index)}
              >
                <X />
              </Button>
              <FieldError id={errorId} className="w-full">
                {error}
              </FieldError>
            </div>
          );
        })}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={conditionRows.fields.length >= 10}
          onClick={() => conditionRows.append(defaultCondition("subject"))}
        >
          <Plus />
          Condition
        </Button>
      </fieldset>

      <fieldset className="space-y-2">
        <legend className="mb-2 text-sm">Then:</legend>
        {actionRows.fields.map((row, index) => {
          const action = actions[index];

          if (!action) return null;
          const error = errors.actions?.[index]?.message ?? null;
          const errorId = id(`action-${index}-error`);

          return (
            <div key={row.id} className="flex flex-wrap items-center gap-2">
              <Choice
                label="Action"
                value={action.type}
                options={actionOptions(index)}
                invalid={Boolean(error)}
                describedBy={error ? errorId : undefined}
                onChange={(type) =>
                  setAction(index, defaultAction(type, folders))
                }
              />
              {action.type === "moveToFolder" ? (
                <Choice
                  label="Folder"
                  value={action.folderId}
                  placeholder="Pick a folder"
                  invalid={Boolean(error)}
                  describedBy={error ? errorId : undefined}
                  options={folders.map(
                    (folder) => [folder.id, folder.name] as const
                  )}
                  onChange={(folderId) =>
                    setAction(index, { ...action, folderId })
                  }
                />
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Remove action"
                disabled={actionRows.fields.length === 1}
                onClick={() => actionRows.remove(index)}
              >
                <X />
              </Button>
              <FieldError id={errorId} className="w-full">
                {error}
              </FieldError>
            </div>
          );
        })}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!unusedAction}
          onClick={() =>
            unusedAction &&
            actionRows.append(defaultAction(unusedAction, folders))
          }
        >
          <Plus />
          Action
        </Button>
        <p className="text-muted-foreground text-xs leading-relaxed">
          Moving and archiving apply to new conversations, as AI sorting does.
        </p>
      </fieldset>

      <label className="flex items-center gap-2 text-sm">
        <Switch
          checked={draft.stopProcessing ?? false}
          onCheckedChange={(stopProcessing) =>
            setValue("stopProcessing", stopProcessing, edit)
          }
        />
        Stop running later rules when this one matches
      </label>

      {showTestResult ? (
        <p className="bg-muted rounded-md px-3 py-2 text-sm" role="status">
          {test.isError
            ? test.error.message
            : `Matches ${test.data.matches} of the last ${test.data.scanned} incoming messages.`}
        </p>
      ) : null}

      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={test.isPending}
          onClick={() => void runTest()}
        >
          {test.isPending ? (
            <LoaderCircle className="animate-spin" />
          ) : (
            <FlaskConical />
          )}
          Test on recent mail
        </Button>
        <Button type="submit" disabled={save.isPending}>
          {save.isPending ? <LoaderCircle className="animate-spin" /> : null}
          {rule ? "Save rule" : "Create rule"}
        </Button>
      </div>
    </form>
  );
}
