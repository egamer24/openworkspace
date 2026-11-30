import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ShieldAlert, UserPlus } from "lucide-react";
import { useState } from "react";
import { Navigate, useNavigate, useParams } from "react-router";
import { toast } from "sonner";

import type { AccessLinkKind } from "../../shared/auth";
import { required } from "../../shared/invariant";
import { userTargetRefusalReason } from "../../shared/workspace";
import { useAuth } from "../auth/auth-context";
import { SectionShell } from "../components/section-shell";
import { Button } from "../components/ui/button";
import { api, queryErrorBlocksContent, responseJson } from "../lib/api";
import { sessionQueryKeys } from "../lib/session-query-keys";
import { clientModules } from "../modules";
import { AccessLink } from "./access-link";
import { InviteForm } from "./admin-forms";
import { PeopleList } from "./admin-lists";
import {
  AdminNavigation,
  adminPath,
  useAdminSections,
} from "./admin-navigation";
import type { AdminSection, CoreAdminSection } from "./admin-navigation";
import {
  adminPanelClass,
  AdminPanelBody,
  AdminPanelHeader,
} from "./admin-panel";
import { adminStateQuery, directorySections } from "./admin-queries";
import { AdminQueryError } from "./admin-query-error";
import { Backups } from "./backups";
import { BrandingSettings } from "./branding-settings";
import { ConnectedApps } from "./connected-apps";
import { SsoApps } from "./sso-apps";
import { TeamsManager } from "./teams-manager";
import type {
  AdminOidcProvider,
  AdminPermission,
  AdminSamlProvider,
  AdminUser,
  UpdateUserInput,
} from "./types";
import { UpdateNotice, useDismissedUpdate } from "./update-notice";
import {
  UserAccessEditor,
  UserPermissionsEditor,
  UserTeamsEditor,
} from "./user-access-editor";
import { UserMailboxes } from "./user-mailboxes";
import { AdminUserSessions } from "./user-sessions";
import { WebhooksManager } from "./webhooks-manager";

type CoreAdminView = CoreAdminSection | "invite" | "user";

/** A core view or a module's section. */
type AdminView = CoreAdminView | (string & {});

type ResourceDetailView = Extract<
  CoreAdminView,
  "sso-applications" | "teams" | "webhooks"
>;

const coreViewCopy: Record<
  CoreAdminView,
  { title: string; description: string }
> = {
  people: {
    title: "People",
    description: "Workspace members, what they may manage, and account access.",
  },
  teams: {
    title: "Teams",
    description:
      "Groups of people, with shared inboxes, mailing lists, and access to apps.",
  },
  "sso-applications": {
    title: "Single sign-on apps",
    description:
      "Apps people sign in to with their account here, over OpenID Connect or SAML.",
  },
  webhooks: {
    title: "Webhooks",
    description: "Signed account events delivered to external systems.",
  },
  "connected-apps": {
    title: "Connected apps",
    description:
      "Apps anyone in the workspace connected to their account: who approved each, and what it may do.",
  },
  branding: {
    title: "Branding",
    description:
      "Your workspace's name and logo, in the app's header and browser tab; the logo is on the sign-in screen too.",
  },
  backups: {
    title: "Backups",
    description:
      "Daily copies of the workspace and each app's data, in a bucket of their own.",
  },
  invite: {
    title: "Invite person",
    description: "Create a personal mailbox and a one-time registration link.",
  },
  user: {
    title: "Person",
    description: "Profile, mailboxes, permissions, and passkey recovery.",
  },
};

const parentViews: Partial<Record<CoreAdminView, CoreAdminView>> = {
  user: "people",
  invite: "people",
};

const resourceDetailCopy: Record<
  ResourceDetailView,
  (creating: boolean) => { title: string; description: string }
> = {
  "sso-applications": (creating) => ({
    title: creating ? "Add an app" : "Single sign-on app",
    description: creating
      ? "Fill in what the app shows on its SSO settings page, then give it this workspace's values."
      : "How the app signs people in, who may, and what it learns about them.",
  }),
  teams: (creating) => ({
    title: creating ? "New team" : "Team",
    description: "Team details, addresses, and members.",
  }),
  webhooks: (creating) => ({
    title: creating ? "New webhook" : "Webhook endpoint",
    description: "Endpoint settings and subscribed events.",
  }),
};

function isCoreAdminView(view: AdminView): view is CoreAdminView {
  return Object.hasOwn(coreViewCopy, view);
}

function viewCopy(view: AdminView) {
  if (isCoreAdminView(view)) return coreViewCopy[view];

  return clientModules()
    .flatMap((module) => module.admin ?? [])
    .find((section) => section.id === view);
}

function isResourceDetailView(view: AdminView): view is ResourceDetailView {
  return Object.hasOwn(resourceDetailCopy, view);
}

/**
 * Administration at /admin/:section, and a record in it at
 * /admin/:section/:id ("new" adds one; people use /admin/people/invite).
 * /admin opens the first permitted section: Branding for administrators.
 */
export function AdminPage() {
  const { section, id } = useParams();
  const sections = useAdminSections();

  if (!section || !sections.some((item) => item.id === section)) {
    const first = sections[0]?.id;

    return <Navigate to={first ? adminPath(first) : "/"} replace />;
  }

  return <AdminSectionPage section={section} recordId={id} />;
}

function AdminSectionPage({
  section,
  recordId,
}: {
  section: AdminSection;
  recordId: string | undefined;
}) {
  const navigate = useNavigate();
  const client = useQueryClient();

  const view: AdminView =
    section === "people" && recordId
      ? recordId === "invite"
        ? "invite"
        : "user"
      : section;

  const selectedId = view === "invite" ? undefined : recordId;

  const [generatedLink, setGeneratedLink] = useState<{
    kind: AccessLinkKind;
    url: string;
    userId: string;
  }>();

  const needsDirectory = Object.hasOwn(directorySections, section);
  const state = useQuery({ ...adminStateQuery, enabled: needsDirectory });
  const auth = useAuth();

  /** The API's rule: administrators act on anyone, others on people no more powerful than themselves. */
  const actor = auth.user;
  const dismissedUpdate = useDismissedUpdate();

  const manageable = (user: AdminUser) =>
    actor !== null && userTargetRefusalReason(actor, user) === null;

  const selectedUser = state.data?.users.find((user) => user.id === selectedId);
  const resourceDetail = Boolean(selectedId && isResourceDetailView(view));

  const backView =
    (isCoreAdminView(view) ? parentViews[view] : undefined) ??
    (resourceDetail ? view : undefined);

  // AdminPage only opens sections the person may see, so each has its copy.
  const pageCopy =
    resourceDetail && isResourceDetailView(view)
      ? resourceDetailCopy[view](selectedId === "new")
      : required(viewCopy(view), `Admin section ${view} has no title`);

  const updateUser = useMutation({
    mutationFn: async ({ id, input }: { id: string; input: UpdateUserInput }) =>
      responseJson(
        await api.api.admin.users[":id"].$patch({ param: { id }, json: input })
      ),
    onSuccess: async (_result, { id, input }) => {
      const permissionsChanged =
        input.role !== undefined || input.permissions !== undefined;

      if (permissionsChanged || input.status === "disabled") {
        setGeneratedLink((link) => (link?.userId === id ? undefined : link));
      }

      if (permissionsChanged) {
        const invited =
          state.data?.users.find((user) => user.id === id)?.status ===
          "invited";

        toast.success(
          invited
            ? "Permissions updated. Create a new invitation link."
            : generatedLink?.userId === id
              ? "Permissions updated. Create a new recovery link if needed."
              : "Permissions updated"
        );
        await client.invalidateQueries({ queryKey: ["admin-state"] });

        return;
      }

      toast.success(
        input.status === "disabled" ? "Account disabled" : "User access updated"
      );
      await Promise.all([
        invalidateAdminData(client),
        client.invalidateQueries({ queryKey: sessionQueryKeys.adminUser(id) }),
      ]);
    },
    onError: (error) => toast.error(error.message),
  });

  const createAccessLink = useMutation({
    mutationFn: async (userId: string) =>
      responseJson(
        await api.api.admin.users[":id"]["access-link"].$post({
          param: { id: userId },
        })
      ),
    onSuccess: (result, userId) => {
      setGeneratedLink({ ...result.accessLink, userId });
    },
    onError: (error) => toast.error(error.message),
  });

  const deleteUser = useMutation({
    mutationFn: async (id: string) =>
      responseJson(await api.api.admin.users[":id"].$delete({ param: { id } })),
    onSuccess: async () => {
      toast.success("Person deleted");
      go("people");
      await invalidateAdminData(client);
    },
    onError: (error) => toast.error(error.message),
  });

  function saveSelectedUser(input: UpdateUserInput, onSaved?: () => void) {
    if (selectedUser) {
      updateUser.mutate({ id: selectedUser.id, input }, { onSuccess: onSaved });
    }
  }

  function go(next: AdminView, id?: string) {
    setGeneratedLink(undefined);

    if (next === "invite") navigate(adminPath("people", "invite"));
    else if (next === "user") navigate(adminPath("people", id));
    else navigate(adminPath(next, id));
  }

  return (
    <SectionShell
      area="Administration"
      className="max-w-5xl"
      title={pageCopy.title}
      description={pageCopy.description}
      actions={
        backView ? (
          <Button variant="outline" size="sm" onClick={() => go(backView)}>
            <ArrowLeft /> Back to list
          </Button>
        ) : null
      }
      renderNavigation={(onNavigate) => (
        <AdminNavigation
          value={section}
          updateNotice={
            actor?.role === "admin" && <UpdateNotice {...dismissedUpdate} />
          }
          onNavigate={() => {
            setGeneratedLink(undefined);
            onNavigate?.();
          }}
        />
      )}
    >
      {view === "branding" ? (
        <BrandingSettings />
      ) : needsDirectory && queryErrorBlocksContent(state) ? (
        <AdminQueryError query={state} message="Administration unavailable" />
      ) : (
        <>
          {needsDirectory && state.isRefetchError && (
            <AdminQueryError
              query={state}
              message="Couldn’t refresh the directory."
            />
          )}
          {needsDirectory && (
            <UnlistedDomainsNotice
              domains={state.data?.unlistedMailDomains ?? []}
            />
          )}
          {view === "people" && (
            <div className="max-w-3xl space-y-3">
              <div className="flex justify-end">
                <Button size="sm" onClick={() => go("invite")}>
                  <UserPlus /> Invite person
                </Button>
              </div>
              <PeopleList
                users={state.data?.users}
                loading={state.isLoading}
                onManage={(id) => go("user", id)}
                onInvite={() => go("invite")}
              />
            </div>
          )}
          {view === "sso-applications" && (
            <SsoApps
              oidcClients={state.data?.oidcClients ?? []}
              samlApplications={state.data?.samlApplications ?? []}
              oidcProvider={state.data?.oidcProvider ?? unavailableOidcProvider}
              samlProvider={state.data?.samlProvider ?? unavailableSamlProvider}
              teams={state.data?.teams ?? []}
              loading={state.isLoading}
              selectedId={selectedId}
              onSelect={(id) => go("sso-applications", id)}
            />
          )}
          {view === "teams" && (
            <TeamsManager
              teams={state.data?.teams ?? []}
              users={state.data?.users ?? []}
              mailboxes={state.data?.mailboxes ?? []}
              domains={state.data?.mailDomains ?? []}
              loading={state.isLoading}
              selectedId={selectedId}
              onSelect={(id) => go("teams", id)}
            />
          )}
          {clientModules()
            .flatMap((module) => module.admin ?? [])
            .map(({ id, Component }) =>
              view === id ? <Component key={id} /> : null
            )}
          {view === "webhooks" && (
            <WebhooksManager
              selectedId={selectedId}
              onSelect={(id) => go("webhooks", id)}
            />
          )}
          {view === "connected-apps" && <ConnectedApps />}
          {view === "backups" && <Backups />}
          {view === "invite" && state.data && (
            <div className="max-w-3xl">
              <InviteForm
                domains={state.data.mailDomains}
                onInvited={() => void invalidateAdminData(client)}
              />
            </div>
          )}
          {view === "user" && selectedUser && !manageable(selectedUser) && (
            <div className="max-w-3xl space-y-6">
              <UnmanageablePerson
                user={selectedUser}
                availablePermissions={state.data?.availablePermissions ?? []}
              />
            </div>
          )}
          {view === "user" && selectedUser && manageable(selectedUser) && (
            <div className="max-w-3xl space-y-6">
              <UserAccessEditor
                // Accepting the invitation brings the account switch.
                key={`${selectedUser.id}:${selectedUser.status === "invited"}`}
                user={selectedUser}
                pending={updateUser.isPending}
                accessLinkPending={createAccessLink.isPending}
                deletePending={deleteUser.isPending}
                onCreateAccessLink={() =>
                  createAccessLink.mutate(selectedUser.id)
                }
                onDelete={() => deleteUser.mutate(selectedUser.id)}
                onSubmit={saveSelectedUser}
              />
              <UserMailboxes
                key={`mailboxes-${selectedUser.id}`}
                user={selectedUser}
                mailboxes={(state.data?.mailboxes ?? []).filter(
                  (mailbox) => mailbox.ownerUserId === selectedUser.id
                )}
                domains={state.data?.mailDomains ?? []}
              />
              <UserTeamsEditor
                key={`teams-${selectedUser.id}`}
                user={selectedUser}
                teams={state.data?.teams ?? []}
              />
              <UserPermissionsEditor
                key={`permissions-${selectedUser.id}`}
                pending={updateUser.isPending || createAccessLink.isPending}
                onSubmit={saveSelectedUser}
                user={selectedUser}
                availablePermissions={state.data?.availablePermissions ?? []}
              />
              <AdminUserSessions userId={selectedUser.id} />
              {generatedLink?.userId === selectedUser.id && (
                <AccessLink
                  kind={generatedLink.kind}
                  url={generatedLink.url}
                  key={generatedLink.url}
                  recipient={selectedUser.personalEmail ?? selectedUser.name}
                />
              )}
            </div>
          )}
          {view === "user" && state.data && !selectedUser && (
            <MissingAdminRecord label="Person" onBack={() => go("people")} />
          )}
        </>
      )}
    </SectionShell>
  );
}

const unavailableOidcProvider: AdminOidcProvider = {
  configured: false,
  issuer: null,
  discoveryUrl: null,
  authorizationUrl: null,
  tokenUrl: null,
  userinfoUrl: null,
  jwksUrl: null,
  endSessionUrl: null,
  configurationError: null,
};

const unavailableSamlProvider: AdminSamlProvider = {
  configured: false,
  entityId: null,
  metadataUrl: null,
  ssoUrl: null,
  certificatePem: null,
  certificateFingerprint: null,
  certificateExpiresAt: null,
  configurationError: null,
};

/** A person the signed-in delegate may see but not change, and why. */
function UnmanageablePerson({
  user,
  availablePermissions,
}: {
  user: AdminUser;
  availablePermissions: AdminPermission[];
}) {
  const auth = useAuth();

  const beyond = user.permissions
    .filter((permission) => !auth.user?.permissions.includes(permission))
    .map(
      (permission) =>
        availablePermissions.find((item) => item.id === permission)?.label ??
        permission
    );

  return (
    <div className={adminPanelClass}>
      <AdminPanelHeader
        Icon={ShieldAlert}
        title={user.name}
        description={user.personalEmail ?? undefined}
      />
      <AdminPanelBody>
        <p className="text-[0.8125rem] font-semibold">
          Only an administrator can manage this person
        </p>
        <p className="text-muted-foreground mt-1 text-xs leading-5 text-pretty">
          {user.role === "admin"
            ? "They are an administrator. Their account, mailboxes, teams and sessions are managed by other administrators."
            : `They can also ${beyond.map((label) => label.toLocaleLowerCase()).join(", ")}, which you can't. You can only manage people whose permissions you also hold.`}
        </p>
      </AdminPanelBody>
    </div>
  );
}

function MissingAdminRecord({
  label,
  onBack,
}: {
  label: string;
  onBack: () => void;
}) {
  return (
    <div className="border-border bg-surface rounded-xl border py-16 text-center">
      <p className="text-base font-semibold">{label} not found</p>
      <p className="text-muted-foreground mt-1.5 text-sm">
        It may have been removed or the link is stale.
      </p>
      <Button className="mt-5" variant="outline" size="sm" onClick={onBack}>
        <ArrowLeft /> Back to list
      </Button>
    </div>
  );
}

async function invalidateAdminData(client: ReturnType<typeof useQueryClient>) {
  await Promise.all([
    client.invalidateQueries({ queryKey: ["admin-state"] }),
    client.invalidateQueries({ queryKey: ["mailboxes"] }),
  ]);
}

/**
 * Addresses on domains that `mailDomains` no longer lists keep working, but
 * no new address can go there; says so until they are moved or deleted.
 */
function UnlistedDomainsNotice({ domains }: { domains: readonly string[] }) {
  if (domains.length === 0) return null;

  return (
    <div
      role="status"
      className="border-destructive/30 bg-destructive/5 mb-4 flex max-w-3xl gap-2 rounded-lg border px-3 py-2.5 text-xs leading-5"
    >
      <ShieldAlert className="text-destructive mt-0.5 size-4 shrink-0" />
      <p className="text-pretty">
        <span className="font-semibold">
          {domains.join(", ")} {domains.length === 1 ? "is" : "are"} no longer
          in mailDomains.
        </span>{" "}
        Addresses there keep working, but no new ones can be created. Add{" "}
        {domains.length === 1 ? "it" : "them"} back in alchemy.run.ts, or delete
        those addresses.
      </p>
    </div>
  );
}
