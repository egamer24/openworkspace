import { zodResolver } from "@hookform/resolvers/zod";
import {
  ApiError,
  Badge,
  Button,
  DateTimePicker,
  FieldError,
  Input,
  Label,
  PlaceholderFrame,
  RadioGroup,
  RadioCard,
  Switch,
  queryErrorBlocksContent,
  responseJson,
  useDelayedPending,
} from "@open-workspace/core/ui";
import type { SuccessfulResponse } from "@open-workspace/core/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LoaderCircle } from "lucide-react";
import { useRef } from "react";
import { useController, useForm } from "react-hook-form";
import type { Control, UseFormRegister } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { autoReplyAudiences } from "../../shared/mail";
import type { AutoReplyAudience } from "../../shared/mail";
import { useAddressSection } from "../admin/address-sections";
import { mailApi } from "../lib/mail-api";
import { RichContentEditor } from "./rich-content-editor";
import type { RichContentEditorHandle } from "./rich-content-editor";
import { autoReplyQuery } from "./settings-queries";

const autoReplyRoute = mailApi.api.mail.mailboxes[":id"]["auto-reply"];

export type AutoReplyState = SuccessfulResponse<
  Awaited<ReturnType<typeof autoReplyRoute.$get>>
>;

type SavedMessage = NonNullable<AutoReplyState["settings"]>["inside"];

/** Where the app shows a saved auto-reply image (worker/mail/auto-reply-routes.ts). */
function autoReplyImageUrl(mailboxId: string, contentId: string) {
  return `/api/mail/mailboxes/${encodeURIComponent(mailboxId)}/auto-reply/images/${encodeURIComponent(contentId)}`;
}

function at(value: string | Date | null | undefined) {
  return value
    ? new Date(value).toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : "";
}

function autoReplyStatusLabel(state: AutoReplyState) {
  const { status, settings } = state;

  if (status === "scheduled") return `Starts ${at(settings?.startsAt)}`;

  if (status === "active") {
    return settings?.endsAt ? `On until ${at(settings.endsAt)}` : "On";
  }

  if (status === "ended") return `Ended ${at(settings?.endsAt)}`;

  return "Off";
}

function dateOf(value: string | Date | null | undefined) {
  return value ? new Date(value) : null;
}

const intervalMessage = "Enter a whole number of days from 1 to 30";

/** The rich text lives in the editors; `body` is each one's HTML, for dirtiness. */
const messageSchema = z.object({
  enabled: z.boolean(),
  subject: z.string(),
  body: z.string(),
});

const autoReplySchema = z.object({
  enabled: z.boolean(),
  startsAt: z.number().nullable(),
  endsAt: z.number().nullable(),
  replyIntervalDays: z
    .number(intervalMessage)
    .int(intervalMessage)
    .min(1, intervalMessage)
    .max(30, intervalMessage),
  inside: messageSchema,
  outside: messageSchema.extend({ audience: z.enum(autoReplyAudiences) }),
});

type AutoReplyValues = z.infer<typeof autoReplySchema>;

/** One of the two messages: whether it is sent, its subject and its text. */
function MessageFields({
  id,
  name,
  title,
  description,
  mailboxId,
  saved,
  uploadMailboxId,
  control,
  register,
  editor,
  children,
}: {
  id: string;
  name: "inside" | "outside";
  title: string;
  description: string;
  mailboxId: string;
  saved: SavedMessage | undefined;
  uploadMailboxId: string | undefined;
  control: Control<AutoReplyValues>;
  register: UseFormRegister<AutoReplyValues>;
  editor: React.RefObject<RichContentEditorHandle | null>;
  children?: React.ReactNode;
}) {
  const enabled = useController({ control, name: `${name}.enabled` }).field;
  const body = useController({ control, name: `${name}.body` }).field;

  return (
    <fieldset className="border-border/70 min-w-0 space-y-3 rounded-lg border p-3">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <legend className="text-sm font-medium">{title}</legend>
          <p className="text-muted-foreground text-xs">{description}</p>
        </div>
        <Switch
          aria-label={`Reply to ${title.toLowerCase()}`}
          checked={enabled.value}
          onCheckedChange={enabled.onChange}
        />
      </div>
      {children}
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-subject`}>Subject</Label>
        <Input
          id={`${id}-subject`}
          maxLength={998}
          placeholder="Auto: <original subject>"
          {...register(`${name}.subject`)}
        />
      </div>
      <RichContentEditor
        ref={editor}
        saved={saved ? { ownerId: mailboxId, ...saved } : null}
        imageUrl={autoReplyImageUrl}
        uploadMailboxId={uploadMailboxId}
        label={`Message to ${title.toLowerCase()}`}
        placeholder="Thanks for your message. I'm away until Monday and will reply when I'm back."
        disabled={false}
        onChange={body.onChange}
      />
    </fieldset>
  );
}

/**
 * A mailbox's auto-reply: when it runs, and one message for people inside
 * the workspace and one for everyone else, each in the shared rich content
 * editor and each able to be off. With a Save button of its own, or, inside
 * an address editor (`section`), saved by its "Save address".
 */
function AutoReplyForm({
  mailbox,
  state,
  uploadMailboxId,
  section,
}: {
  mailbox: { id: string; address: string };
  state: AutoReplyState;
  uploadMailboxId: string | undefined;
  section: boolean;
}) {
  const client = useQueryClient();
  const saved = state.settings;
  const id = `auto-reply-${mailbox.id}`;
  const insideEditor = useRef<RichContentEditorHandle>(null);
  const outsideEditor = useRef<RichContentEditorHandle>(null);

  const {
    formState: { isDirty, isValid, defaultValues, errors },
    control,
    getValues,
    handleSubmit,
    register,
    reset,
    setValue,
  } = useForm({
    resolver: zodResolver(autoReplySchema),
    mode: "onChange",
    defaultValues: {
      enabled: saved?.enabled ?? false,
      startsAt: dateOf(saved?.startsAt)?.getTime() ?? null,
      endsAt: dateOf(saved?.endsAt)?.getTime() ?? null,
      replyIntervalDays: saved?.replyIntervalDays ?? 4,
      inside: {
        enabled: saved?.inside.enabled ?? true,
        subject: saved?.inside.subject ?? "",
        body: "",
      },
      outside: {
        enabled: saved?.outside.enabled ?? true,
        subject: saved?.outside.subject ?? "",
        body: "",
        audience: saved?.outside.audience ?? "everyone",
      },
    },
    // The compiler keeps register's refs, so a reset keeps them too.
    resetOptions: { keepFieldsRef: true },
  });

  const enabled = useController({ control, name: "enabled" }).field;
  const startsAt = useController({ control, name: "startsAt" }).field;
  const endsAt = useController({ control, name: "endsAt" }).field;
  const audience = useController({ control, name: "outside.audience" }).field;
  const intervalError = errors.replyIntervalDays?.message;

  async function submit(values: AutoReplyValues) {
    const inside = insideEditor.current?.value();
    const outside = outsideEditor.current?.value();

    if (!inside || !outside) return;

    const result = await responseJson(
      await autoReplyRoute.$put({
        param: { id: mailbox.id },
        json: {
          enabled:
            values.enabled === defaultValues?.enabled
              ? undefined
              : values.enabled,
          startsAt: values.startsAt
            ? new Date(values.startsAt).toISOString()
            : null,
          endsAt: values.endsAt ? new Date(values.endsAt).toISOString() : null,
          replyIntervalDays: values.replyIntervalDays,
          inside: {
            ...inside,
            enabled: values.inside.enabled,
            subject: values.inside.subject || null,
          },
          outside: {
            ...outside,
            enabled: values.outside.enabled,
            subject: values.outside.subject || null,
            audience: values.outside.audience,
          },
        },
      })
    );

    client.setQueryData(autoReplyQuery(mailbox.id).queryKey, result);
    const savedEnabled = result.settings?.enabled ?? false;

    // Apply the mailbox's switch unless the user changed it during this save.
    if (getValues("enabled") === values.enabled) {
      setValue("enabled", savedEnabled);
    }

    reset({ ...values, enabled: savedEnabled }, { keepValues: true });
  }

  const save = () =>
    handleSubmit(submit, (invalid) => {
      throw new Error(invalid.replyIntervalDays?.message ?? "Check the form");
    })();

  // Inside an address editor, its "Save address" saves this; elsewhere a no-op.
  useAddressSection({
    dirty: isDirty,
    save: () =>
      save().catch((error: Error) => {
        throw new Error(`Auto-reply: ${error.message}`, { cause: error });
      }),
  });

  const saveNow = useMutation({
    mutationFn: save,
    onSuccess: () => toast.success("Auto-reply saved"),
    onError: (error) => toast.error(error.message),
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex min-w-0 flex-1 items-center gap-2 text-sm">
          <Switch checked={enabled.value} onCheckedChange={enabled.onChange} />
          Send automatic replies from {mailbox.address}
        </label>
        <Badge variant={state.status === "active" ? "default" : "outline"}>
          {autoReplyStatusLabel(state)}
        </Badge>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-start`}>Start</Label>
          <DateTimePicker
            id={`${id}-start`}
            value={startsAt.value === null ? null : new Date(startsAt.value)}
            placeholder="Now"
            onChange={(value) => startsAt.onChange(value?.getTime() ?? null)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-end`}>End</Label>
          <DateTimePicker
            id={`${id}-end`}
            value={endsAt.value === null ? null : new Date(endsAt.value)}
            placeholder="Until turned off"
            // A day picked as the last one away ends with it, not at 9 AM.
            defaultTime="23:59"
            onChange={(value) => endsAt.onChange(value?.getTime() ?? null)}
          />
        </div>
      </div>

      <MessageFields
        id={`${id}-inside`}
        name="inside"
        title="People in this workspace"
        description="Senders at the workspace's own mail domains."
        mailboxId={mailbox.id}
        saved={saved?.inside}
        uploadMailboxId={uploadMailboxId}
        control={control}
        register={register}
        editor={insideEditor}
      />

      <MessageFields
        id={`${id}-outside`}
        name="outside"
        title="People outside the workspace"
        description="Everyone else who writes to this address."
        mailboxId={mailbox.id}
        saved={saved?.outside}
        uploadMailboxId={uploadMailboxId}
        control={control}
        register={register}
        editor={outsideEditor}
      >
        <RadioGroup
          className="sm:grid-cols-2"
          aria-label="Who outside the workspace gets it"
          value={audience.value}
          onValueChange={(value: AutoReplyAudience) => audience.onChange(value)}
        >
          <RadioCard value="everyone" className="text-sm">
            Everyone
          </RadioCard>
          <RadioCard value="knownSenders" className="text-sm">
            Only people this mailbox has written to
          </RadioCard>
        </RadioGroup>
      </MessageFields>

      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Label htmlFor={`${id}-interval`} className="font-normal">
          The same sender gets at most one reply every
        </Label>
        <Input
          id={`${id}-interval`}
          type="number"
          min={1}
          max={30}
          className="w-16"
          aria-invalid={Boolean(intervalError) || undefined}
          aria-describedby={intervalError ? `${id}-interval-error` : undefined}
          {...register("replyIntervalDays", { valueAsNumber: true })}
        />
        <span>days</span>
        {section ? null : (
          <Button
            type="button"
            size="sm"
            className="ml-auto"
            disabled={saveNow.isPending || !isDirty || !isValid}
            onClick={() => saveNow.mutate()}
          >
            {saveNow.isPending && <LoaderCircle className="animate-spin" />}
            Save
          </Button>
        )}
      </div>
      <FieldError id={`${id}-interval-error`}>{intervalError}</FieldError>
    </div>
  );
}

/** One mailbox's auto-reply, loaded; Settings, Teams and People use it. */
export function MailboxAutoReply({
  mailbox,
  uploadMailboxId,
  section = false,
}: {
  mailbox: { id: string; address: string };
  /** A mailbox the person can send from, for images. */
  uploadMailboxId: string | undefined;
  section?: boolean;
}) {
  const query = useQuery({ ...autoReplyQuery(mailbox.id), gcTime: 0 });
  const spinner = useDelayedPending(query.isPending);

  if (query.isPending || spinner) {
    return (
      <PlaceholderFrame shown={spinner}>
        <div className="text-muted-foreground flex items-center gap-2 py-2 text-sm">
          <LoaderCircle className="size-4 animate-spin" /> Loading auto-reply…
        </div>
      </PlaceholderFrame>
    );
  }

  // In an address editor whose delivery was just switched to a mailbox:
  // the address keeps no mail yet, so it has no auto-reply until saved.
  if (
    section &&
    query.error instanceof ApiError &&
    query.error.status === 404
  ) {
    return (
      <p className="text-muted-foreground py-2 text-sm">
        Save the address first, then set its auto-reply.
      </p>
    );
  }

  if (!query.data || queryErrorBlocksContent(query)) {
    return (
      <p className="text-destructive py-2 text-sm">
        The auto-reply for {mailbox.address} couldn't be loaded.
      </p>
    );
  }

  return (
    <AutoReplyForm
      key={mailbox.id}
      mailbox={mailbox}
      state={query.data}
      uploadMailboxId={uploadMailboxId}
      section={section}
    />
  );
}
