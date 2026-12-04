import { Button, Switch } from "@open-workspace/core/ui";
import type { SuccessfulResponse } from "@open-workspace/core/ui";
import { useMutation } from "@tanstack/react-query";
import { LoaderCircle } from "lucide-react";
import { useRef } from "react";
import { useController, useForm } from "react-hook-form";
import { toast } from "sonner";

import { useAddressSection } from "../admin/address-sections";
import type { mailApi } from "../lib/mail-api";
import { signatureImageUrl } from "../mail/signature";
import { RichContentEditor } from "./rich-content-editor";
import type {
  RichContentEditorHandle,
  RichContentValue,
} from "./rich-content-editor";

export type SavedSignature = SuccessfulResponse<
  Awaited<ReturnType<typeof mailApi.api.mail.signature.$get>>
>["signature"];

type SignatureForm = { useOnNew: boolean; useOnReply: boolean; body: string };

export type SignatureBody = RichContentValue & {
  useOnNew: boolean;
  useOnReply: boolean;
};

/**
 * A signature: its text and images in the shared rich content editor, and
 * the switches for new messages and for replies and forwards. With a Save
 * button of its own, or, inside an address editor (`section`), saved by
 * the editor's "Save address" through `useAddressSection`.
 */
export function SignatureEditor({
  saved,
  uploadMailboxId,
  label,
  placeholder,
  section = false,
  onSave,
}: {
  saved: SavedSignature;
  uploadMailboxId: string | undefined;
  label: string;
  placeholder: string;
  section?: boolean;
  onSave: (body: SignatureBody) => Promise<void>;
}) {
  const editor = useRef<RichContentEditorHandle>(null);

  // The editor owns the text; `body` is its HTML, so edits make the form dirty.
  const {
    control,
    formState: { isDirty },
    handleSubmit,
    reset,
  } = useForm<SignatureForm>({
    defaultValues: {
      useOnNew: saved?.useOnNew ?? true,
      useOnReply: saved?.useOnReply ?? true,
      body: "",
    },
  });

  const body = useController({ control, name: "body" }).field;
  const newMessages = useController({ control, name: "useOnNew" }).field;
  const replies = useController({ control, name: "useOnReply" }).field;

  async function submit(submitted: SignatureForm) {
    const value = editor.current?.value();

    if (!value) return;

    await onSave({
      ...value,
      useOnNew: submitted.useOnNew,
      useOnReply: submitted.useOnReply,
    });
    reset(submitted, { keepValues: true });
  }

  const save = () => handleSubmit(submit)();

  // Inside an address editor, its "Save address" saves this; elsewhere a no-op.
  useAddressSection({
    dirty: isDirty,
    save: () =>
      save().catch((error: Error) => {
        throw new Error(`Signature: ${error.message}`, { cause: error });
      }),
  });

  const saveNow = useMutation({
    mutationFn: save,
    onSuccess: () => toast.success("Signature saved"),
    onError: (error) => toast.error(error.message),
  });

  return (
    <div className="space-y-3">
      <RichContentEditor
        ref={editor}
        saved={saved}
        imageUrl={signatureImageUrl}
        uploadMailboxId={uploadMailboxId}
        label={label}
        placeholder={placeholder}
        disabled={saveNow.isPending}
        onChange={body.onChange}
        onSubmitShortcut={section ? undefined : () => saveNow.mutate()}
      />
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <label className="flex items-center gap-2 text-sm">
          <Switch
            checked={newMessages.value}
            onCheckedChange={(checked) => newMessages.onChange(checked)}
          />
          New messages
        </label>
        <label className="flex items-center gap-2 text-sm">
          <Switch
            checked={replies.value}
            onCheckedChange={(checked) => replies.onChange(checked)}
          />
          Replies and forwards
        </label>
        {section ? null : (
          <Button
            type="button"
            size="sm"
            className="ml-auto"
            disabled={saveNow.isPending || !isDirty}
            onClick={() => saveNow.mutate()}
          >
            {saveNow.isPending && <LoaderCircle className="animate-spin" />}
            Save
          </Button>
        )}
      </div>
    </div>
  );
}
