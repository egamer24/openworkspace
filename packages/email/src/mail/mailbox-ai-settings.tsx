import {
  Badge,
  Button,
  DialogFooter,
  Input,
  Label,
  PlaceholderFrame,
  Skeleton,
  Textarea,
  queryErrorBlocksContent,
  responseJson,
  useDelayedPending,
} from "@open-workspace/core/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LoaderCircle, Save } from "lucide-react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";

import { mailApi } from "../lib/mail-api";
import { mailboxAiQuery } from "./mail-queries";
import type {
  MailboxAiConfiguration,
  MailboxAiSettings as MailboxAiSettingsValue,
} from "./types";

export function MailboxAiSettings({
  mailboxId,
  active,
  canEdit,
}: {
  mailboxId: string;
  active: boolean;
  /** False for a shared inbox to someone who doesn't manage teams. */
  canEdit: boolean;
}) {
  const settings = useQuery({ ...mailboxAiQuery(mailboxId), enabled: active });
  const skeleton = useDelayedPending(settings.isLoading);

  if (settings.isLoading || skeleton) {
    return (
      <PlaceholderFrame shown={skeleton}>
        <div className="space-y-4 py-2">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-28 w-full" />
        </div>
      </PlaceholderFrame>
    );
  }

  if (queryErrorBlocksContent(settings)) {
    return (
      <div className="border-border/70 flex items-center justify-between gap-4 border-y py-4">
        <p className="text-muted-foreground text-sm">
          Mailbox AI settings are unavailable.
        </p>
        <Button
          type="button"
          variant="outline"
          onClick={() => void settings.refetch()}
        >
          Try again
        </Button>
      </div>
    );
  }

  return settings.data ? (
    <MailboxAiSettingsForm
      key={mailboxId}
      mailboxId={mailboxId}
      initial={settings.data.settings}
      canEdit={canEdit}
    />
  ) : null;
}

function MailboxAiSettingsForm({
  mailboxId,
  initial,
  canEdit,
}: {
  mailboxId: string;
  initial: MailboxAiSettingsValue;
  canEdit: boolean;
}) {
  const client = useQueryClient();

  const {
    formState: { isDirty },
    getValues,
    handleSubmit,
    register,
    reset,
    setValue,
  } = useForm({
    defaultValues: initial.configuration,
    // The compiler keeps register's refs, so a reset keeps them too.
    resetOptions: { keepFieldsRef: true },
  });

  const save = useMutation({
    mutationFn: async (input: MailboxAiConfiguration) =>
      responseJson(
        await mailApi.api.mail.mailboxes[":id"].ai.$put({
          param: { id: mailboxId },
          json: input,
        })
      ),
    onSuccess: async (result, submitted) => {
      const saved = result.settings.configuration;

      // Apply the server's trimmed text only while it still matches the submission.
      if (getValues("instructions") === submitted.instructions) {
        setValue("instructions", saved.instructions);
      }

      reset(saved, { keepValues: true });
      toast.success("Mailbox AI rules updated");
      await client.invalidateQueries({ queryKey: ["mailbox-ai", mailboxId] });
    },
    onError: (error) => toast.error(error.message),
  });

  const submit = handleSubmit((submitted) => save.mutate(submitted));

  return (
    <form className="space-y-5" onSubmit={submit}>
      {canEdit ? null : (
        <p className="text-muted-foreground text-sm">
          Only people who manage teams change a shared inbox's AI sorting.
        </p>
      )}
      <div className="border-border/70 flex items-start justify-between gap-4 border-y py-4">
        <div>
          <p className="text-sm font-medium">Processing status</p>
          <p className="text-muted-foreground mt-1 text-xs">
            Set for the whole workspace in its configuration. Your settings are
            kept while it is off.
          </p>
        </div>
        <Badge variant={initial.globalEnabled ? "default" : "outline"}>
          {initial.globalEnabled ? "Enabled" : "Off"}
        </Badge>
      </div>

      <div className="space-y-2">
        <Label htmlFor={`mailbox-ai-confidence-${mailboxId}`}>
          Minimum confidence
        </Label>
        <div className="flex items-center gap-2">
          <Input
            id={`mailbox-ai-confidence-${mailboxId}`}
            className="w-24 tabular-nums"
            type="number"
            min={50}
            max={100}
            step={5}
            required
            readOnly={!canEdit}
            {...register("confidenceThreshold", { valueAsNumber: true })}
          />
          <span className="text-muted-foreground text-sm">%</span>
        </div>
        <p className="text-muted-foreground text-xs">
          Lower-confidence decisions stay in Inbox.
        </p>
      </div>

      <div className="space-y-2">
        <Label htmlFor={`mailbox-ai-instructions-${mailboxId}`}>
          Classification rules
        </Label>
        <Textarea
          id={`mailbox-ai-instructions-${mailboxId}`}
          className="min-h-32 resize-y"
          maxLength={4000}
          readOnly={!canEdit}
          placeholder="For example: partnership requests go to Product. Treat newsletters as spam only when clearly unsolicited."
          {...register("instructions")}
        />
        <p className="text-muted-foreground text-xs">
          Refer to custom folders by the names shown in navigation. If nothing
          matches, mail stays in Inbox.
        </p>
      </div>

      <DialogFooter hidden={!canEdit}>
        <Button type="submit" disabled={save.isPending || !isDirty}>
          {save.isPending ? (
            <LoaderCircle className="animate-spin" />
          ) : (
            <Save />
          )}
          Save rules
        </Button>
      </DialogFooter>
    </form>
  );
}
