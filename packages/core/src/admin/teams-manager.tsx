import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ChevronRight,
  LoaderCircle,
  Plus,
  Save,
  Trash2,
  UsersRound,
} from "lucide-react";
import { useId, useState } from "react";
import type { ChangeEvent } from "react";
import { Controller, useController, useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { Button } from "../components/ui/button";
import { PlaceholderFrame } from "../components/ui/delayed-fallback";
import { FieldError } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Skeleton } from "../components/ui/skeleton";
import { Switch } from "../components/ui/switch";
import { Textarea } from "../components/ui/textarea";
import { useConfirm } from "../hooks/use-confirm";
import { useDelayedPending } from "../hooks/use-delayed-pending";
import { api, responseJson } from "../lib/api";
import {
  AdminListEmpty,
  adminListClass,
  adminPanelClass,
  AdminPanelBody,
  AdminPanelFooter,
} from "./admin-panel";
import { TeamSections } from "./module-sections";
import { toSlug } from "./slug";
import { TeamAddresses } from "./team-addresses";
import { memberCountLabel, teamMemberCount } from "./team-delivery";
import { TeamMemberAccess } from "./team-member-access";
import { memberChangeRequest } from "./team-member-change";
import type { AdminMailbox, AdminTeam, AdminUser } from "./types";

export function TeamsManager({
  teams,
  users,
  mailboxes,
  domains,
  loading = false,
  selectedId,
  onSelect,
}: {
  teams: AdminTeam[];
  users: AdminUser[];
  mailboxes: AdminMailbox[];
  /** Mail domains new addresses may use, primary first. */
  domains: readonly string[];
  loading?: boolean;
  selectedId?: string;
  onSelect: (id?: string) => void;
}) {
  const queryClient = useQueryClient();

  const selected =
    selectedId === "new"
      ? undefined
      : teams.find((team) => team.id === selectedId);

  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["admin-state"] }),
      queryClient.invalidateQueries({ queryKey: ["mailboxes"] }),
    ]);
  }

  const skeleton = useDelayedPending(loading);

  if (loading || skeleton) {
    return (
      <PlaceholderFrame shown={skeleton}>
        <div className="max-w-3xl space-y-3">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-40 w-full" />
        </div>
      </PlaceholderFrame>
    );
  }

  if (!selectedId) {
    return (
      <div className="max-w-3xl space-y-3">
        <div className="flex items-center justify-between gap-4 px-1">
          <p className="text-muted-foreground text-xs">
            {teams.length === 1 ? "1 team" : `${teams.length} teams`}
          </p>
          <Button size="sm" onClick={() => onSelect("new")}>
            <Plus /> New team
          </Button>
        </div>
        <div className={adminListClass}>
          {teams.map((team) => {
            const teamMailboxes = mailboxes.filter(
              (mailbox) => mailbox.teamId === team.id
            );

            return (
              <button
                key={team.id}
                type="button"
                className="hover:bg-accent/45 flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors"
                onClick={() => onSelect(team.id)}
              >
                <span className="bg-primary/12 text-primary grid size-9 shrink-0 place-items-center rounded-lg">
                  <UsersRound className="size-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold">
                    {team.name}
                  </span>
                  <span className="text-muted-foreground block truncate text-xs">
                    {teamMailboxes.length
                      ? teamMailboxes
                          .map((mailbox) => mailbox.address)
                          .join(", ")
                      : team.description || "No team mailbox"}
                  </span>
                </span>
                <span className="text-muted-foreground text-xs tabular-nums">
                  {team.everyone
                    ? "Everyone"
                    : memberCountLabel(teamMemberCount(team, users))}
                </span>
                <ChevronRight className="text-muted-foreground size-4 shrink-0" />
              </button>
            );
          })}
          {teams.length === 0 ? (
            <AdminListEmpty Icon={UsersRound} title="No teams yet">
              Teams group people. Give a team an address as a shared inbox, or
              as a mailing list that reaches everyone on it.
            </AdminListEmpty>
          ) : null}
        </div>
      </div>
    );
  }

  if (selectedId !== "new" && !selected) {
    return (
      <div className={`${adminPanelClass} max-w-3xl px-6 py-12 text-center`}>
        <p className="text-muted-foreground text-sm">Team not found.</p>
      </div>
    );
  }

  return (
    <div className="max-w-3xl">
      <TeamEditor
        key={selected?.id ?? "new"}
        team={selected}
        users={users}
        mailboxes={
          selected
            ? mailboxes.filter((mailbox) => mailbox.teamId === selected.id)
            : []
        }
        domains={domains}
        onSaved={refresh}
        onCreated={onSelect}
        onDeleted={async () => {
          await refresh();
          onSelect();
        }}
      />
    </div>
  );
}

const teamFormSchema = z.object({
  name: z.string().trim().min(2, "Use at least 2 characters").max(80),
  slug: z
    .string()
    .trim()
    .min(2, "Use at least 2 characters")
    .max(64)
    .regex(
      /^[a-z0-9]+(?:-[a-z0-9]+)*$/u,
      "Use lowercase letters and digits, with single hyphens between them"
    ),
  description: z.string().trim().max(240),
  everyone: z.boolean(),
  members: z.array(z.object({ userId: z.string(), canSend: z.boolean() })),
});

function teamForm(team?: AdminTeam) {
  return {
    name: team?.name ?? "",
    slug: team?.slug ?? "",
    description: team?.description ?? "",
    everyone: team?.everyone ?? false,
    members: team?.members ?? [],
  } satisfies z.input<typeof teamFormSchema>;
}

function TeamEditor({
  team,
  users,
  mailboxes,
  domains,
  onSaved,
  onCreated,
  onDeleted,
}: {
  team?: AdminTeam;
  users: AdminUser[];
  mailboxes: AdminMailbox[];
  /** Mail domains new addresses may use, primary first. */
  domains: readonly string[];
  onSaved: () => Promise<void>;
  onCreated: (id: string) => void;
  onDeleted: () => Promise<void>;
}) {
  // Starts from the team as loaded; a save sends only what this admin
  // changed, so another admin's change meanwhile is kept.
  const {
    control,
    formState: { defaultValues, dirtyFields, errors, isDirty },
    getValues,
    handleSubmit,
    register,
    reset,
    setValue,
  } = useForm({
    resolver: zodResolver(teamFormSchema),
    defaultValues: teamForm(team),
    // The compiler keeps register's refs, so a reset keeps them too.
    resetOptions: { keepFieldsRef: true },
  });

  const everyone = useController({ control, name: "everyone" }).field;
  const [slugEdited, setSlugEdited] = useState(Boolean(team));

  const save = useMutation({
    mutationFn: async ({
      submitted,
      changed,
      members,
    }: {
      submitted: z.output<typeof teamFormSchema>;
      changed: typeof dirtyFields;
      /** The members the form started from. */
      members: z.output<typeof teamFormSchema>["members"];
    }) => {
      const description = submitted.description || null;

      if (!team) {
        return responseJson(
          await api.api.admin.teams.$post({
            json: {
              name: submitted.name,
              slug: submitted.slug,
              description,
              everyone: submitted.everyone,
              members: submitted.members,
            },
          })
        );
      }

      await responseJson(
        await api.api.admin.teams[":id"].$patch({
          param: { id: team.id },
          json: {
            name: changed.name ? submitted.name : undefined,
            slug: changed.slug ? submitted.slug : undefined,
            description: changed.description ? description : undefined,
            everyone: changed.everyone ? submitted.everyone : undefined,
            members: memberChangeRequest(members, submitted.members),
          },
        })
      );

      return { teamId: team.id };
    },
    onSuccess: async (_result, { submitted }) => {
      // Apply normalization only to fields that still match the submitted text.
      for (const key of ["name", "slug", "description"] as const) {
        if (getValues(key).trim() === submitted[key]) {
          setValue(key, submitted[key]);
        }
      }

      // An everyone team keeps no explicit membership rows.
      if (
        submitted.everyone &&
        !memberChangeRequest(submitted.members, getValues("members"))
      ) {
        setValue("members", []);
      }

      reset(
        { ...submitted, members: submitted.everyone ? [] : submitted.members },
        { keepValues: true }
      );
      toast.success(team ? "Team updated" : "Team created");
      await onSaved();
    },
    onError: (error) => toast.error(error.message),
  });

  const remove = useMutation({
    mutationFn: async () => {
      if (!team) return;
      await responseJson(
        await api.api.admin.teams[":id"].$delete({ param: { id: team.id } })
      );
    },
    onSuccess: async () => {
      toast.success("Team deleted");
      await onDeleted();
    },
    onError: (error) => toast.error(error.message),
  });

  const submit = handleSubmit((submitted) =>
    save.mutate(
      {
        submitted,
        changed: { ...dirtyFields },
        members: teamFormSchema.shape.members.parse(defaultValues?.members),
      },
      {
        // A per-call callback runs only while this editor is still mounted.
        onSuccess: ({ teamId }) => {
          if (!team) onCreated(teamId);
        },
      }
    )
  );

  const { confirm, dialog: confirmDialog } = useConfirm();
  const deleteHintId = useId();
  const formId = useId();

  return (
    <div className={adminPanelClass}>
      {/* The addresses save on their own, so they sit outside the form,
          between its fields and its footer; Save names the form. */}
      <form id={formId} onSubmit={submit} inert={!team && save.isPending}>
        <div className="border-border/70 bg-surface-sunken/60 border-b px-5 py-4">
          <p className="text-muted-foreground font-mono text-[11px] tracking-[0.06em]">
            {team ? team.id : "New team"}
          </p>
          <h2 className="mt-1.5 text-lg font-semibold tracking-[-0.02em]">
            {team?.name ?? "Create a team"}
          </h2>
        </div>
        <AdminPanelBody className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="team-name">Name</Label>
              <Input
                id="team-name"
                placeholder="Design"
                required
                {...register("name", {
                  onChange: (event: ChangeEvent<HTMLInputElement>) => {
                    if (!slugEdited) {
                      setValue("slug", toSlug(event.target.value));
                    }
                  },
                })}
              />
              <FieldError errors={[errors.name]} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="team-slug">Handle</Label>
              <Controller
                control={control}
                name="slug"
                render={({ field }) => (
                  <Input
                    {...field}
                    id="team-slug"
                    className="font-mono"
                    onChange={(event) => {
                      setSlugEdited(true);
                      field.onChange(event.target.value.toLowerCase());
                    }}
                    pattern="[a-z0-9]+(?:-[a-z0-9]+)*"
                    required
                  />
                )}
              />
              <FieldError errors={[errors.slug]} />
              <p className="text-muted-foreground text-[11px]">
                Shared with SSO apps you allow, in the groups claim.
              </p>
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="team-description">Description</Label>
            <Textarea
              id="team-description"
              placeholder="What this team does"
              {...register("description")}
            />
            <FieldError errors={[errors.description]} />
          </div>

          {!team && (
            <p className="text-muted-foreground text-xs">
              Create the team, then give it addresses: shared inboxes or mailing
              lists.
            </p>
          )}

          <fieldset>
            <legend className="text-foreground/85 mb-2.5 text-[0.8125rem] font-semibold">
              Members
            </legend>
            <label className="bg-surface-sunken/50 ring-border mb-3 flex items-center justify-between gap-4 rounded-xl px-3.5 py-3 ring-1">
              <span className="min-w-0">
                <span className="block text-[0.8125rem] font-semibold">
                  Everyone in the workspace
                </span>
                <span className="text-muted-foreground block text-xs">
                  People join when they are activated and leave when they are
                  disabled. All of them can send.
                </span>
              </span>
              <Switch
                checked={everyone.value}
                onCheckedChange={(checked) => everyone.onChange(checked)}
              />
            </label>
            {everyone.value ? null : (
              <Controller
                control={control}
                name="members"
                render={({ field }) => (
                  <TeamMemberAccess
                    users={users}
                    value={field.value}
                    onChange={field.onChange}
                  />
                )}
              />
            )}
          </fieldset>
        </AdminPanelBody>
      </form>
      {team && (
        <AdminPanelBody className="space-y-5 pt-0">
          <TeamAddresses team={team} mailboxes={mailboxes} domains={domains} />
          <TeamSections team={team} />
        </AdminPanelBody>
      )}
      <AdminPanelFooter className={team ? "justify-between" : undefined}>
        {team && (
          <div className="flex min-w-0 items-center gap-3">
            <Button
              type="button"
              variant="destructive"
              disabled={remove.isPending || mailboxes.length > 0}
              aria-describedby={mailboxes.length > 0 ? deleteHintId : undefined}
              onClick={async () => {
                const confirmed = await confirm({
                  title: `Delete ${team.name}?`,
                  description:
                    "The team is removed for everyone. Its members keep their accounts.",
                  action: "Delete team",
                  destructive: true,
                });

                if (confirmed) remove.mutate();
              }}
            >
              <Trash2 /> Delete
            </Button>
            {mailboxes.length > 0 ? (
              <p id={deleteHintId} className="text-muted-foreground text-xs">
                Delete the team's addresses first.
              </p>
            ) : null}
          </div>
        )}
        <Button
          type="submit"
          form={formId}
          disabled={save.isPending || (team && !isDirty)}
        >
          {save.isPending ? (
            <LoaderCircle className="animate-spin" />
          ) : (
            <Save />
          )}
          {team ? "Save team" : "Create team"}
        </Button>
      </AdminPanelFooter>
      {confirmDialog}
    </div>
  );
}
