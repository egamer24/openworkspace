import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation } from "@tanstack/react-query";
import {
  FlaskConical,
  Inbox,
  LoaderCircle,
  TriangleAlert,
  RotateCw,
  Save,
  Trash2,
  Webhook,
} from "lucide-react";
import { useState } from "react";
import { Controller, useController, useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { mergeWebhookEvents } from "../../shared/webhooks";
import type { WebhookEventType } from "../../shared/webhooks";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { FieldError } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Switch } from "../components/ui/switch";
import { api, responseJson } from "../lib/api";
import { clientModules } from "../modules";
import {
  adminPanelClass,
  AdminPanelBody,
  AdminPanelFooter,
  AdminPanelHeader,
} from "./admin-panel";
import type {
  AdminWebhook,
  AdminWebhookResources,
  WebhookInput,
} from "./types";

/** The events this app can send: the modules' first, in their order, then core's. */
function offeredEvents() {
  return mergeWebhookEvents(clientModules());
}

/** What the endpoint needs to save; events about a resource need the ones they cover. */
function webhookFormSchema(offered: ReturnType<typeof offeredEvents>) {
  return z
    .object({
      name: z
        .string()
        .trim()
        .min(2, "Use at least 2 characters")
        .max(80, "Use at most 80 characters"),
      url: z
        .string()
        .trim()
        .startsWith("https://", "Webhook URL must use HTTPS")
        .max(2048),
      events: z.array(z.string()).min(1, "Choose at least one event"),
      resourceIds: z.array(z.string()),
      enabled: z.boolean(),
    })
    .refine(
      (input) =>
        !input.events.some((event) => offered[event]?.resource) ||
        input.resourceIds.length > 0,
      {
        path: ["resourceIds"],
        message: "Choose what its events are about.",
      }
    );
}

export function webhookEventLabel(event: string) {
  return offeredEvents()[event]?.label ?? event;
}

/**
 * What an endpoint covers that no longer gets events: whoever saved it
 * can't open it any more, or it is gone.
 */
export function UnavailableResources({ webhook }: { webhook: AdminWebhook }) {
  const unavailable = webhook.resources.filter(
    (resource) => !resource.available
  );

  if (!unavailable.length) return null;
  const gone = unavailable.filter((resource) => resource.label === null);
  const lost = unavailable.filter((resource) => resource.label !== null);
  const owner = webhook.savedBy ?? "Whoever saved this endpoint";

  return (
    <div className="bg-warning/12 ring-warning/30 space-y-1 rounded-lg px-3.5 py-2.5 text-xs leading-5 text-pretty ring-1">
      {lost.length ? (
        <p className="flex items-start gap-2">
          <TriangleAlert className="text-warning mt-0.5 size-3.5 shrink-0" />
          <span>
            Events about {lost.map((resource) => resource.label).join(", ")} are
            not delivered: {owner}, who saved this endpoint, can no longer open{" "}
            {lost.length === 1 ? "it" : "them"}.
          </span>
        </p>
      ) : null}
      {gone.length ? (
        <p className="flex items-start gap-2">
          <TriangleAlert className="text-warning mt-0.5 size-3.5 shrink-0" />
          <span>
            {gone.length === 1
              ? "Something it covered is gone or no longer gets events"
              : `${gone.length} things it covered are gone or no longer get events`}
            ; remove {gone.length === 1 ? "it" : "them"} here.
          </span>
        </p>
      ) : null}
    </div>
  );
}

function webhookForm({
  name,
  url,
  events,
  resourceIds,
  enabled,
}: WebhookInput) {
  return { name, url, events, resourceIds, enabled };
}

export function WebhookEditor({
  webhook,
  resources,
  onSaved,
  onCreated,
  onDeleted,
  onSecret,
}: {
  webhook?: AdminWebhook;
  /** What the signed-in person may choose for events about each kind of resource. */
  resources: AdminWebhookResources;
  onSaved: () => Promise<void>;
  onCreated: (id: string) => void;
  onDeleted: () => Promise<void>;
  onSecret: (secret: string) => void;
}) {
  const managed = webhook?.managedBy === "deployment";
  const offered = offeredEvents();

  const saved = webhook && webhookForm(webhook);

  const {
    control,
    formState: { dirtyFields, errors, isDirty, isValid },
    handleSubmit,
    register,
    reset,
  } = useForm<WebhookInput>({
    resolver: zodResolver(webhookFormSchema(offered)),
    mode: "onChange",
    // The compiler keeps register's refs, so a reset keeps them too.
    resetOptions: { keepFieldsRef: true },
    defaultValues: saved ?? {
      name: "",
      url: "",
      events: Object.keys(offered).slice(0, 1),
      resourceIds: [],
      enabled: true,
    },
  });

  // An event about a resource says at once that it needs one chosen.
  const { field: eventsField } = useController({
    control,
    name: "events",
    rules: { deps: ["resourceIds"] },
  });

  const { field: resourceIdsField } = useController({
    control,
    name: "resourceIds",
  });

  const input = {
    events: eventsField.value,
    resourceIds: resourceIdsField.value,
  };

  // The kinds of resource the chosen events are about, in the order listed.
  const chosenKinds = new Set(
    input.events.flatMap((event) => {
      const kind = offered[event]?.resource;

      return kind === undefined ? [] : [kind];
    })
  );

  const aboutResources = chosenKinds.size > 0;

  const selectable = new Set(
    resources.flatMap((resource) => resource.items.map((item) => item.id))
  );

  const resumeDelivery =
    !isDirty &&
    webhook?.enabled &&
    aboutResources &&
    webhook.resources.some((resource) => !resource.available) &&
    webhook.resourceIds.every((id) => selectable.has(id));

  // The endpoint's own resources stay listed, even ones the viewer can't choose.
  const choices = resources
    .filter((resource) => chosenKinds.has(resource.kind))
    .map((resource) => ({
      ...resource,
      items: [
        ...resource.items.map((item) => ({ ...item, locked: false })),
        ...(webhook?.resources ?? [])
          .filter(
            (own) =>
              !selectable.has(own.id) &&
              (own.kind ?? resources[0]?.kind) === resource.kind
          )
          .map((own) => ({
            id: own.id,
            label: own.label ?? "Removed",
            description:
              own.label === null
                ? "Gone, or no longer gets events"
                : "You can't open this",
            locked: true,
          })),
      ],
    }));

  // An endpoint keeps events no module here sends any more until they are unticked.
  const events = [...new Set([...Object.keys(offered), ...input.events])];

  const [confirmation, setConfirmation] = useState<"delete" | "rotate" | null>(
    null
  );

  const save = useMutation({
    mutationFn: async (payload: WebhookInput) => {
      if (webhook) {
        const result = await responseJson(
          await api.api.admin.webhooks[":id"].$patch({
            param: { id: webhook.id },
            json: {
              name: dirtyFields.name ? payload.name : undefined,
              url: dirtyFields.url ? payload.url : undefined,
              enabled: dirtyFields.enabled ? payload.enabled : undefined,
              events: dirtyFields.events ? payload.events : undefined,
              resourceIds:
                dirtyFields.resourceIds ||
                resumeDelivery ||
                (dirtyFields.events && !aboutResources)
                  ? payload.resourceIds
                  : undefined,
            },
          })
        );

        return { webhook: result.webhook, signingSecret: undefined };
      }

      return responseJson(
        await api.api.admin.webhooks.$post({ json: payload })
      );
    },
    onSuccess: async (result) => {
      reset(webhookForm(result.webhook));

      if (result.signingSecret) onSecret(result.signingSecret);
      toast.success(webhook ? "Webhook updated" : "Webhook created");
      await onSaved();
    },
    onError: (error) => toast.error(error.message),
  });

  const remove = useMutation({
    mutationFn: async () => {
      if (!webhook) return;
      await responseJson(
        await api.api.admin.webhooks[":id"].$delete({
          param: { id: webhook.id },
        })
      );
    },
    onSuccess: async () => {
      toast.success("Webhook deleted");
      setConfirmation(null);
      await onDeleted();
    },
    onError: (error) => toast.error(error.message),
  });

  const rotate = useMutation({
    mutationFn: async () => {
      if (!webhook) throw new Error("Save the webhook first");

      return responseJson(
        await api.api.admin.webhooks[":id"]["rotate-secret"].$post({
          param: { id: webhook.id },
        })
      );
    },
    onSuccess: (result) => {
      setConfirmation(null);
      onSecret(result.signingSecret);
      toast.success("Signing secret rotated");
    },
    onError: (error) => toast.error(error.message),
  });

  const test = useMutation({
    mutationFn: async () => {
      if (!webhook) throw new Error("Save the webhook first");

      return responseJson(
        await api.api.admin.webhooks[":id"].test.$post({
          param: { id: webhook.id },
        })
      );
    },
    onSuccess: () => toast.success("Test delivery queued"),
    onError: (error) => toast.error(error.message),
  });

  function toggleEvent(event: WebhookEventType, checked: boolean) {
    eventsField.onChange(
      checked
        ? [...input.events, event]
        : input.events.filter((candidate) => candidate !== event)
    );
  }

  function toggleResource(id: string, checked: boolean) {
    resourceIdsField.onChange(
      checked
        ? [...input.resourceIds, id]
        : input.resourceIds.filter((candidate) => candidate !== id)
    );
  }

  const submit = handleSubmit((submitted) =>
    save.mutate(
      // Resources belong to events about them only.
      submitted.events.some((event) => offered[event]?.resource)
        ? submitted
        : { ...submitted, resourceIds: [] },
      {
        onSuccess: (result) => {
          if (!webhook) onCreated(result.webhook.id);
        },
      }
    )
  );

  const busy = save.isPending || remove.isPending || rotate.isPending;

  return (
    <>
      <form className={adminPanelClass} onSubmit={submit}>
        <AdminPanelHeader
          Icon={Webhook}
          title={webhook ? webhook.name : "New webhook"}
          description="Selected events are delivered across the workspace; events about mailboxes and the like only for the ones chosen below."
        />
        <AdminPanelBody className="space-y-6">
          {managed ? (
            <p className="text-muted-foreground text-xs leading-relaxed">
              Declared in{" "}
              <code className="text-foreground/75 font-mono">
                alchemy.run.ts
              </code>
              : change it there and deploy. Its signing secret is the{" "}
              <code className="text-foreground/75 font-mono">Webhook</code>{" "}
              resource's
              <code className="text-foreground/75 ml-1 font-mono">secret</code>.
            </p>
          ) : null}
          <fieldset
            disabled={managed || save.isPending}
            className="min-w-0 space-y-6"
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="webhook-name">Name</Label>
                <Input
                  id="webhook-name"
                  maxLength={80}
                  placeholder="Automation service"
                  {...register("name")}
                />
                <FieldError errors={[errors.name]} />
              </div>
              <div className="space-y-2 sm:col-span-2">
                <Label htmlFor="webhook-url">Endpoint URL</Label>
                <Input
                  id="webhook-url"
                  type="url"
                  maxLength={2048}
                  placeholder="https://example.com/webhooks/openworkspace"
                  className="font-mono text-xs"
                  {...register("url")}
                />
                <FieldError errors={[errors.url]} />
                <p className="text-muted-foreground text-xs">
                  HTTPS is required.
                </p>
              </div>
            </div>

            <fieldset className="border-border/70 min-w-0 border-t pt-5">
              {/* Floated so the legend sits inside the box, under the rule, not on it. */}
              <legend className="float-left mb-3 w-full text-sm font-semibold">
                Events
              </legend>
              <div className="clear-left grid gap-x-6 gap-y-4 sm:grid-cols-2">
                {events.map((event) => (
                  <label
                    key={event}
                    className="flex cursor-pointer items-start gap-3"
                  >
                    <Checkbox
                      className="mt-0.5"
                      checked={input.events.includes(event)}
                      onCheckedChange={(checked) => toggleEvent(event, checked)}
                    />
                    <span>
                      <span className="block text-sm font-medium">
                        {offered[event]?.label ?? event}
                      </span>
                      <span className="text-muted-foreground mt-0.5 block text-xs leading-relaxed">
                        {offered[event]?.description ??
                          "Not sent by this workspace's modules."}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
              <FieldError className="mt-3" errors={[errors.events]} />
            </fieldset>

            {aboutResources && !managed ? (
              <>
                {webhook ? <UnavailableResources webhook={webhook} /> : null}
                {choices.map((resource) => (
                  <fieldset
                    key={resource.kind}
                    className="border-border/70 min-w-0 border-t pt-5"
                  >
                    <legend className="float-left w-full text-sm font-semibold">
                      {resource.label}
                    </legend>
                    <p className="text-muted-foreground clear-left mb-3 pt-0.5 text-xs leading-relaxed">
                      Events about these are sent only while you can open them;
                      you can choose the ones you have access to.
                    </p>
                    {resource.items.length ? (
                      <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
                        {resource.items.map((item) => (
                          <label
                            key={item.id}
                            className="flex cursor-pointer items-start gap-3"
                          >
                            <Checkbox
                              className="mt-0.5"
                              checked={input.resourceIds.includes(item.id)}
                              // One you can't open may only be removed.
                              disabled={
                                item.locked &&
                                !input.resourceIds.includes(item.id)
                              }
                              onCheckedChange={(checked) =>
                                toggleResource(item.id, checked)
                              }
                            />
                            <span className="min-w-0">
                              <span className="block truncate text-sm font-medium">
                                {item.label}
                              </span>
                              {item.description ? (
                                <span className="text-muted-foreground mt-0.5 block truncate text-xs">
                                  {item.description}
                                </span>
                              ) : null}
                            </span>
                          </label>
                        ))}
                      </div>
                    ) : (
                      <p className="text-muted-foreground flex items-center gap-2 text-xs">
                        <Inbox className="size-3.5" /> You can't open any of
                        these, so none of their events can be sent.
                      </p>
                    )}
                  </fieldset>
                ))}
                <FieldError errors={[errors.resourceIds]} />
              </>
            ) : null}

            <div className="border-border/70 flex items-center justify-between gap-6 border-t pt-5">
              <div>
                <p className="text-sm font-medium">Endpoint enabled</p>
                <p className="text-muted-foreground mt-0.5 text-xs">
                  Pausing preserves its URL, events, and delivery history.
                </p>
              </div>
              <Controller
                control={control}
                name="enabled"
                render={({ field }) => (
                  <Switch
                    checked={field.value}
                    onCheckedChange={(checked) => field.onChange(checked)}
                  />
                )}
              />
            </div>
          </fieldset>
        </AdminPanelBody>
        <AdminPanelFooter className="justify-between">
          <div className="flex flex-wrap gap-2">
            {webhook ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy || test.isPending || dirtyFields.url}
                  onClick={() => test.mutate()}
                >
                  {test.isPending ? (
                    <LoaderCircle className="animate-spin" />
                  ) : (
                    <FlaskConical />
                  )}
                  Send test
                </Button>
                {managed ? null : (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={busy}
                      onClick={() => setConfirmation("rotate")}
                    >
                      <RotateCw /> Rotate secret
                    </Button>
                    <Button
                      type="button"
                      variant="destructive"
                      disabled={busy}
                      onClick={() => setConfirmation("delete")}
                    >
                      <Trash2 /> Delete
                    </Button>
                  </>
                )}
              </>
            ) : null}
          </div>
          {managed ? null : (
            <Button
              type="submit"
              disabled={
                !isValid || busy || (webhook && !isDirty && !resumeDelivery)
              }
            >
              {save.isPending ? (
                <LoaderCircle className="animate-spin" />
              ) : (
                <Save />
              )}
              {resumeDelivery
                ? "Resume delivery with my access"
                : webhook
                  ? "Save changes"
                  : "Create webhook"}
            </Button>
          )}
        </AdminPanelFooter>
      </form>

      <Dialog
        open={confirmation !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirmation(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {confirmation === "delete"
                ? "Delete webhook?"
                : "Rotate signing secret?"}
            </DialogTitle>
            <DialogDescription>
              {confirmation === "delete"
                ? "Delivery stops immediately and its recent delivery history is removed."
                : "The current secret stops working immediately. Update the receiving service before sending more events."}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => setConfirmation(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant={confirmation === "delete" ? "destructive" : "default"}
              disabled={busy}
              onClick={() =>
                confirmation === "delete" ? remove.mutate() : rotate.mutate()
              }
            >
              {busy ? <LoaderCircle className="animate-spin" /> : null}
              {confirmation === "delete" ? "Delete" : "Rotate secret"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
