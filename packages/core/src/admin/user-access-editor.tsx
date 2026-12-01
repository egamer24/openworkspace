import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  KeyRound,
  Link2Off,
  LoaderCircle,
  Save,
  ShieldCheck,
  Trash2,
  UsersRound,
} from "lucide-react";
import { useId } from "react";
import { Controller, useController, useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { avatarSrc } from "../../shared/avatar";
import { useAuth } from "../auth/auth-context";
import { Avatar, AvatarFallback, AvatarImage } from "../components/ui/avatar";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import { FieldError } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Switch } from "../components/ui/switch";
import { useConfirm } from "../hooks/use-confirm";
import { api, responseJson } from "../lib/api";
import { initials } from "../lib/utils";
import {
  adminPanelClass,
  AdminPanelBody,
  AdminPanelFooter,
  AdminPanelHeader,
} from "./admin-panel";
import { PersonSections, personErasureCopy } from "./module-sections";
import type {
  AdminPermission,
  AdminTeam,
  AdminUser,
  UpdateUserInput,
} from "./types";

const userAccessSchema = z.object({
  name: z.string().trim().min(2, "Use at least 2 characters").max(80),
  active: z.boolean(),
});

type SaveUser = (input: UpdateUserInput, onSaved?: () => void) => void;

export function UserAccessEditor({
  user,
  pending,
  accessLinkPending,
  deletePending,
  onSubmit,
  onCreateAccessLink,
  onDelete,
}: {
  user: AdminUser;
  pending: boolean;
  accessLinkPending: boolean;
  deletePending: boolean;
  onSubmit: SaveUser;
  onCreateAccessLink: () => void;
  /** Deletes the person for good; offered once they are disabled. */
  onDelete: () => void;
}) {
  const { confirm, dialog } = useConfirm();
  const formId = useId();
  const saved = { name: user.name, active: user.status === "active" };

  const {
    control,
    formState: { dirtyFields, errors, isDirty },
    handleSubmit,
    getValues,
    register,
    setValue,
    reset,
  } = useForm({
    resolver: zodResolver(userAccessSchema),
    defaultValues: saved,
    // The compiler keeps register's refs, so a reset keeps them too.
    resetOptions: { keepFieldsRef: true },
  });

  const name = useWatch({ control, name: "name" });
  const active = useController({ control, name: "active" }).field;

  const submit = handleSubmit((submitted) => {
    // Only what this admin changed, so another's change meanwhile stays.
    const input: UpdateUserInput = {};

    if (dirtyFields.name) input.name = submitted.name;

    // An invited person keeps that status until they accept.
    if (user.status !== "invited" && dirtyFields.active) {
      input.status = submitted.active ? "active" : "disabled";
    }

    onSubmit(input, () => {
      if (getValues("name").trim() === submitted.name) {
        setValue("name", submitted.name);
      }

      reset(submitted, { keepValues: true, keepFieldsRef: true });
    });
  });

  return (
    <div className={adminPanelClass}>
      <form id={formId} onSubmit={submit}>
        <AdminPanelHeader
          title={`Manage ${user.name}`}
          description={`Personal mailbox: ${user.personalEmail}`}
        >
          <Avatar className="size-10 shrink-0">
            <AvatarImage src={avatarSrc(user)} />
            <AvatarFallback className="text-xs">
              {initials(name)}
            </AvatarFallback>
          </Avatar>
        </AdminPanelHeader>

        <AdminPanelBody className="space-y-5">
          <div className="space-y-2">
            <Label htmlFor={`user-name-${user.id}`}>Name</Label>
            <Input id={`user-name-${user.id}`} required {...register("name")} />
            <FieldError errors={[errors.name]} />
          </div>
          {user.status !== "invited" && (
            <label className="bg-surface-sunken ring-border flex items-center justify-between gap-4 rounded-xl px-4 py-3 ring-1">
              <span>
                <span className="block text-[0.8125rem] font-semibold">
                  Account access
                </span>
                <span className="text-muted-foreground block text-xs">
                  Disabling signs them out on every device and revokes their
                  OIDC tokens.
                </span>
              </span>
              <Switch
                checked={active.value}
                onCheckedChange={(checked) => active.onChange(checked)}
              />
            </label>
          )}
        </AdminPanelBody>
      </form>
      <PersonSections user={user} />

      <AdminPanelFooter className="justify-between">
        <Button
          type="button"
          variant="outline"
          disabled={pending || accessLinkPending || user.status === "disabled"}
          onClick={onCreateAccessLink}
        >
          {accessLinkPending ? (
            <LoaderCircle className="animate-spin" />
          ) : (
            <KeyRound />
          )}
          {user.status === "invited"
            ? "New invitation link"
            : user.status === "disabled"
              ? "Enable account for recovery"
              : "Recovery link"}
        </Button>
        {user.status === "invited" && (
          <Button
            type="button"
            variant="outline"
            disabled={pending || accessLinkPending}
            onClick={async () => {
              const confirmed = await confirm({
                title: `Revoke the invitation for ${user.name}?`,
                description:
                  "This disables the account and invalidates the invitation link.",
                action: "Revoke invitation",
                destructive: true,
              });

              if (confirmed) onSubmit({ status: "disabled" });
            }}
          >
            <Link2Off /> Revoke invitation
          </Button>
        )}
        {user.status === "disabled" && (
          <Button
            type="button"
            variant="destructive"
            disabled={pending || accessLinkPending || deletePending}
            onClick={async () => {
              const confirmed = await confirm({
                title: `Delete ${user.name} for good?`,
                description: personErasureCopy(),
                action: "Delete person",
                destructive: true,
              });

              if (confirmed) onDelete();
            }}
          >
            {deletePending ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <Trash2 />
            )}
            Delete person
          </Button>
        )}
        <Button
          type="submit"
          form={formId}
          disabled={pending || accessLinkPending || deletePending || !isDirty}
        >
          {pending ? <LoaderCircle className="animate-spin" /> : <Save />}
          Save changes
        </Button>
      </AdminPanelFooter>
      {dialog}
    </div>
  );
}

/**
 * What a person may manage. Administrators manage everything; members may be
 * given parts of the workspace. Only administrators change it.
 */
export function UserPermissionsEditor({
  user,
  availablePermissions,
  pending,
  onSubmit,
}: {
  pending: boolean;
  onSubmit: SaveUser;
  user: AdminUser;
  /** Core's permissions and the installed modules'. */
  availablePermissions: AdminPermission[];
}) {
  const auth = useAuth();

  // Permissions in one order, so that only a different set is a change.
  const saved = {
    role: user.role,
    permissions: user.permissions.toSorted(),
  };

  const {
    control,
    formState: { dirtyFields, isDirty },
    getValues,
    handleSubmit,
    reset,
  } = useForm({
    defaultValues: saved,
  });

  const role = useController({ control, name: "role" }).field;
  const editable = auth.user?.role === "admin" && auth.user.id !== user.id;

  const save = handleSubmit((submitted) => {
    const promoted = submitted.role === "admin";

    const input = promoted
      ? { role: submitted.role, permissions: [] }
      : {
          role: dirtyFields.role ? submitted.role : undefined,
          permissions: dirtyFields.permissions
            ? submitted.permissions
            : undefined,
        };

    onSubmit(input, () => {
      // Promotion clears individual grants. Keep edits if the admin switched back while saving.
      reset(promoted ? { ...submitted, permissions: [] } : submitted, {
        keepValues: !promoted || getValues("role") === "member",
        keepFieldsRef: true,
      });
    });
  });

  return (
    <div className={adminPanelClass}>
      <AdminPanelHeader
        Icon={ShieldCheck}
        title="Permissions"
        description={
          role.value === "admin"
            ? "Administrators manage everything in the workspace."
            : "Members use their mail and apps. Give them parts of the workspace to manage here."
        }
      />
      <AdminPanelBody className="space-y-5">
        <label className="bg-surface-sunken ring-border flex items-center justify-between gap-4 rounded-xl px-4 py-3 ring-1 has-disabled:opacity-70">
          <span>
            <span className="block text-[0.8125rem] font-semibold">
              Administrator
            </span>
            <span className="text-muted-foreground block text-xs">
              Workspace settings, mail domains, and everything below.
            </span>
          </span>
          <Switch
            checked={role.value === "admin"}
            disabled={!editable}
            onCheckedChange={(checked) =>
              role.onChange(checked ? "admin" : "member")
            }
          />
        </label>
        {role.value === "member" ? (
          <Controller
            control={control}
            name="permissions"
            render={({ field }) => (
              <div className="divide-border/60 bg-surface-sunken/50 ring-border divide-y overflow-hidden rounded-xl ring-1">
                {availablePermissions.map(
                  ({ id: permission, label, description }) => (
                    <label
                      key={permission}
                      className="hover:bg-accent/40 flex items-start gap-3 px-3.5 py-2.5 transition-colors has-disabled:opacity-70"
                    >
                      <Checkbox
                        className="mt-0.5"
                        checked={field.value.includes(permission)}
                        disabled={!editable}
                        onCheckedChange={(checked) =>
                          field.onChange(
                            checked
                              ? [...field.value, permission].toSorted()
                              : field.value.filter(
                                  (value) => value !== permission
                                )
                          )
                        }
                      />
                      <span className="min-w-0">
                        <span className="block text-[0.8125rem] font-medium">
                          {label}
                        </span>
                        <span className="text-muted-foreground block text-xs">
                          {description}
                        </span>
                      </span>
                    </label>
                  )
                )}
              </div>
            )}
          />
        ) : null}
      </AdminPanelBody>
      {editable ? (
        <AdminPanelFooter>
          <Button type="button" disabled={!isDirty || pending} onClick={save}>
            {pending ? <LoaderCircle className="animate-spin" /> : <Save />}
            Save permissions
          </Button>
        </AdminPanelFooter>
      ) : null}
    </div>
  );
}

/**
 * The teams a person is on, which decide their team mailboxes and the apps
 * they may sign in to. Everyone includes every active person and is not
 * listed. Changeable by anyone who manages teams.
 */
export function UserTeamsEditor({
  user,
  teams,
}: {
  user: AdminUser;
  teams: AdminTeam[];
}) {
  const auth = useAuth();
  const queryClient = useQueryClient();

  const editable =
    auth.user?.role === "admin" ||
    Boolean(auth.user?.permissions.includes("manage_teams"));

  const listed = teams
    .filter((team) => !team.everyone)
    .sort((a, b) => a.name.localeCompare(b.name));

  const saved = {
    teamIds: listed
      .filter((team) =>
        team.members.some((member) => member.userId === user.id)
      )
      .map((team) => team.id),
  };

  const {
    control,
    formState: { defaultValues, isDirty },
    handleSubmit,
    reset,
  } = useForm({
    defaultValues: saved,
  });

  const save = useMutation({
    mutationFn: async ({
      submitted,
      before,
    }: {
      submitted: typeof saved;
      /** The teams the form started from. */
      before: ReadonlySet<string>;
    }) =>
      responseJson(
        await api.api.admin.teams.person[":userId"].$patch({
          param: { userId: user.id },
          // Only this admin's change, so a team another admin added the
          // person to meanwhile stays.
          json: {
            add: submitted.teamIds.filter((id) => !before.has(id)),
            remove: [...before].filter((id) => !submitted.teamIds.includes(id)),
          },
        })
      ),
    onSuccess: async (_result, { submitted }) => {
      reset(submitted, { keepValues: true, keepFieldsRef: true });
      toast.success("Teams updated");
      await queryClient.invalidateQueries({ queryKey: ["admin-state"] });
    },
    onError: (error) => toast.error(error.message),
  });

  return (
    <div className={adminPanelClass}>
      <AdminPanelHeader
        Icon={UsersRound}
        title="Teams"
        description={`Teams give access to their mailboxes and to single sign-on apps. ${
          user.status === "active"
            ? "Everyone includes this person automatically."
            : "Everyone includes active people only."
        }`}
      />
      <AdminPanelBody>
        {listed.length ? (
          <Controller
            control={control}
            name="teamIds"
            render={({ field }) => (
              <div className="divide-border/60 bg-surface-sunken/50 ring-border divide-y overflow-hidden rounded-xl ring-1">
                {listed.map((team) => (
                  <label
                    key={team.id}
                    className="hover:bg-accent/40 flex items-center gap-3 px-3.5 py-2.5 transition-colors has-disabled:opacity-70"
                  >
                    <Checkbox
                      checked={field.value.includes(team.id)}
                      disabled={!editable}
                      onCheckedChange={(checked) =>
                        // In the list's order, so that only a different set is a change.
                        field.onChange(
                          listed
                            .map((listedTeam) => listedTeam.id)
                            .filter((id) =>
                              id === team.id
                                ? checked
                                : field.value.includes(id)
                            )
                        )
                      }
                    />
                    <span className="min-w-0">
                      <span className="block truncate text-[0.8125rem] font-medium">
                        {team.name}
                      </span>
                      <span className="text-muted-foreground block truncate text-xs">
                        {team.slug}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
            )}
          />
        ) : (
          <p className="text-muted-foreground text-xs">
            No teams yet besides Everyone.
          </p>
        )}
      </AdminPanelBody>
      {editable && listed.length ? (
        <AdminPanelFooter>
          <Button
            type="button"
            disabled={!isDirty || save.isPending}
            onClick={handleSubmit((submitted) =>
              save.mutate({
                submitted,
                before: new Set(
                  defaultValues?.teamIds?.filter((id) => id !== undefined)
                ),
              })
            )}
          >
            {save.isPending ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <Save />
            )}
            Save teams
          </Button>
        </AdminPanelFooter>
      ) : null}
    </div>
  );
}
