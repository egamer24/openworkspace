import { useMutation, useQuery } from "@tanstack/react-query";
import {
  Ban,
  ChevronDown,
  LoaderCircle,
  ShieldAlert,
  TriangleAlert,
} from "lucide-react";
import { useState } from "react";
import { useParams } from "react-router";
import { toast } from "sonner";

import { ACCESS_SCOPE, allowsEnough, groupScopes } from "../../shared/oidc";
import type { ScopeInfo } from "../../shared/oidc";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "../components/ui/collapsible";
import { api, responseJson } from "../lib/api";
import { cn } from "../lib/utils";
import {
  AuthHeading,
  AuthLoading,
  AuthShell,
  AuthUnavailable,
  authAction,
} from "./auth-shell";

/** A scope the app asked for, as the person may answer it. */
type ConsentScope = ScopeInfo & {
  /** Not a choice: `openid`, which the sign-in itself is. */
  required: boolean;
  /** Allowed to begin with: as answered before, or by default. */
  allowed: boolean;
  /** Asked for now, but never before by this app. */
  isNew: boolean;
};

/**
 * One area of the scopes asked for (e.g. Mail), collapsible, its header
 * saying how many are allowed and checking or clearing all of them.
 */
function ScopeSection({
  title,
  scopes,
  open,
  chosen,
  onChange,
}: {
  title: string;
  scopes: ConsentScope[];
  /** Whether it starts unfolded. */
  open: boolean;
  chosen: readonly string[];
  onChange: (ids: readonly string[], allowed: boolean) => void;
}) {
  const choices = scopes.filter((scope) => !scope.required);
  const count = scopes.filter((scope) => chosen.includes(scope.id)).length;
  const all = count === scopes.length;
  const anyNew = scopes.some((scope) => scope.isNew);

  return (
    <section aria-label={title}>
      <Collapsible defaultOpen={open}>
        <div className="flex items-center gap-3 px-3.5 py-2">
          <Checkbox
            aria-label={`Allow everything under ${title}`}
            checked={all}
            indeterminate={count > 0 && !all}
            disabled={!choices.length}
            onCheckedChange={() =>
              onChange(
                choices.map((scope) => scope.id),
                !all
              )
            }
          />
          <CollapsibleTrigger className="group flex min-w-0 flex-1 items-center gap-2 text-left">
            <span className="truncate text-[0.8125rem] font-semibold">
              {title}
            </span>
            {anyNew ? <Badge variant="info">New</Badge> : null}
            <span className="text-muted-foreground ml-auto shrink-0 text-xs tabular-nums">
              {count} of {scopes.length}
            </span>
            <ChevronDown className="text-muted-foreground size-4 shrink-0 transition-transform group-data-[panel-open]:rotate-180" />
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent>
          <ul className="pb-1.5">
            {scopes.map((scope) => (
              <li key={scope.id}>
                {/* The scope's name only as a tooltip: people read what it does. */}
                <label
                  title={scope.id}
                  className="hover:bg-accent/40 flex cursor-pointer items-start gap-3 py-1.5 pr-3.5 pl-10 text-[0.8125rem] leading-5 transition-colors has-disabled:cursor-default has-disabled:hover:bg-transparent"
                >
                  <Checkbox
                    className="mt-px"
                    checked={chosen.includes(scope.id)}
                    disabled={scope.required}
                    onCheckedChange={(checked) => onChange([scope.id], checked)}
                  />
                  <span
                    className={cn(
                      "min-w-0 flex-1 text-pretty",
                      scope.dangerous && "text-destructive font-medium"
                    )}
                  >
                    {scope.label}
                  </span>
                  {scope.isNew ? (
                    <Badge variant="info" className="mt-px">
                      New
                    </Badge>
                  ) : null}
                </label>
              </li>
            ))}
          </ul>
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}

/**
 * The scopes asked for, under Your profile, the modules' groups (e.g. Mail),
 * People and Administration: folded, so the screen stays short, unless
 * there is only one.
 */
function ScopeChooser({
  scopes,
  chosen,
  onChange,
}: {
  scopes: ConsentScope[];
  chosen: readonly string[];
  onChange: (ids: readonly string[], allowed: boolean) => void;
}) {
  const groups = groupScopes(scopes);

  return (
    <div
      aria-label="Requested permissions"
      className="divide-border bg-surface ring-border divide-y rounded-lg text-left ring-1"
    >
      {groups.map(({ group, title }) => (
        <ScopeSection
          key={group}
          title={title}
          scopes={scopes.filter((scope) => scope.group === group)}
          open={groups.length === 1}
          chosen={chosen}
          onChange={onChange}
        />
      ))}
    </div>
  );
}

/** Shown while admin.access is allowed: it is enough to take over accounts. */
function AccessWarning({ clientName }: { clientName: string }) {
  return (
    <div
      role="note"
      aria-label="Account takeover risk"
      className="bg-destructive/8 ring-destructive/25 dark:bg-destructive/12 mt-4 rounded-lg px-3.5 py-3 text-left ring-1"
    >
      <p className="text-destructive flex items-center gap-2 text-[0.8125rem] font-semibold">
        <ShieldAlert className="size-4 shrink-0" />
        Full control over people's access
      </p>
      <p className="mt-1.5 text-[0.8125rem] leading-5 text-pretty">
        {clientName} could make anyone an administrator, change what people may
        manage, and create recovery links that take over their accounts,
        including yours. Allow this only for an app you trust with the whole
        workspace.
      </p>
      <p className="text-muted-foreground mt-1 font-mono text-[0.6875rem]">
        {ACCESS_SCOPE}
      </p>
    </div>
  );
}

export function OidcConsentScreen() {
  const { requestId = "" } = useParams();

  const request = useQuery({
    queryKey: ["oidc-consent", requestId],
    queryFn: async () =>
      responseJson(
        await api.api.oidc.consent[":id"].$get({
          param: { id: requestId },
        })
      ),
  });

  // Null until the person changes something: until then, the defaults.
  const [choice, setChoice] = useState<readonly string[] | null>(null);

  const decision = useMutation({
    mutationFn: async (scopes: readonly string[] | null) =>
      responseJson(
        await api.api.oidc.consent[":id"].$post({
          param: { id: requestId },
          json: scopes
            ? { approved: true, scopes: [...scopes] }
            : { approved: false },
        })
      ),
    onSuccess: ({ redirectTo }) => window.location.assign(redirectTo),
    onError: (error) => toast.error(error.message),
  });

  if (request.isLoading) {
    return (
      <AuthShell>
        <AuthLoading />
      </AuthShell>
    );
  }

  if (request.isError || !request.data) {
    return (
      <AuthShell>
        <AuthUnavailable
          title="Request expired"
          description="This authorization request expired or belongs to another session. Go back to the app and try again."
          action="Go to OpenWorkspace"
        />
      </AuthShell>
    );
  }

  const consent = request.data.request;
  const selfRegistered = consent.clientRegistration !== "admin";

  const workspaceAccess = consent.scopes.some(
    (scope) => scope.group !== "identity"
  );

  const nothingToGrant = consent.scopes.length === 0;

  const chosen =
    choice ??
    consent.scopes.filter((scope) => scope.allowed).map((scope) => scope.id);

  const choose = (ids: readonly string[], allowed: boolean) =>
    setChoice(
      allowed
        ? [...new Set([...chosen, ...ids])]
        : chosen.filter((id) => !ids.includes(id))
    );

  return (
    <AuthShell>
      {selfRegistered ? (
        <>
          <AuthHeading
            title={`Allow ${consent.clientName} to use your account?`}
            description="An app wants to work with your workspace through OpenWorkspace, on your behalf."
          />
          {/* Hosts wrap, never cut: their end names who it is. */}
          <dl className="bg-surface ring-border mt-5 grid gap-1 rounded-lg px-3.5 py-2.5 text-left text-xs ring-1">
            {consent.clientHost ? (
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-muted-foreground">Published by</dt>
                <dd className="min-w-0 text-right font-mono text-[0.8125rem] font-semibold break-all">
                  {consent.clientHost}
                </dd>
              </div>
            ) : null}
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-muted-foreground">Returns you to</dt>
              <dd className="min-w-0 text-right font-mono text-[0.8125rem] font-medium break-all">
                {consent.redirectHost}
              </dd>
            </div>
          </dl>
          <p className="bg-warning/10 ring-warning/25 mt-3 flex items-start gap-2.5 rounded-lg px-3.5 py-3 text-left text-xs leading-5 text-pretty ring-1">
            <TriangleAlert className="text-warning mt-0.5 size-3.5 shrink-0" />
            <span>
              {consent.redirectElsewhere ? (
                <>
                  It sends you back to{" "}
                  <span className="font-mono font-medium">
                    {consent.redirectHost}
                  </span>
                  , not to{" "}
                  <span className="font-mono font-medium">
                    {consent.clientHost}
                  </span>
                  , which published it. That is normal for apps on your own
                  computer; otherwise it may be an impostor.{" "}
                </>
              ) : consent.clientHost ? null : (
                <>The app named itself; OpenWorkspace has not verified it. </>
              )}
              Continue only if you just connected it yourself. You can
              disconnect it any time in Settings → Connected apps.
            </span>
          </p>
        </>
      ) : (
        <AuthHeading
          title={`Continue to ${consent.clientName}`}
          description={
            workspaceAccess
              ? "This application wants to work with your workspace for you, besides confirming who you are."
              : "This application is asking OpenWorkspace to confirm your identity."
          }
        />
      )}

      {nothingToGrant ? (
        <p className="bg-surface ring-border mt-6 rounded-lg px-3.5 py-3 text-left text-[0.8125rem] leading-5 text-pretty ring-1">
          Nothing {consent.clientName} asked for is available to you, so there
          is nothing to allow.
        </p>
      ) : (
        <>
          <p className="text-muted-foreground mt-6 mb-2 text-xs font-medium">
            Choose what {consent.clientName} may do
          </p>
          <ScopeChooser
            scopes={consent.scopes}
            chosen={chosen}
            onChange={choose}
          />
          {chosen.includes(ACCESS_SCOPE) ? (
            <AccessWarning clientName={consent.clientName} />
          ) : null}
        </>
      )}

      {consent.unavailableScopes.length ? (
        <section className="mt-4 text-left" aria-label="Not available to you">
          <h2 className="text-muted-foreground mb-1.5 text-[0.6875rem] font-semibold tracking-wide uppercase">
            Not available to you
          </h2>
          <ul className="ring-border ring-dashed space-y-1 rounded-lg px-3.5 py-2.5 ring-1">
            {consent.unavailableScopes.map((scope) => (
              <li
                key={scope.id}
                className="text-muted-foreground flex gap-2.5 text-xs leading-5"
              >
                <Ban className="mt-0.5 size-3.5 shrink-0" />
                <span className="text-pretty">{scope.label}</span>
              </li>
            ))}
          </ul>
          <p className="text-muted-foreground mt-1.5 text-xs text-pretty">
            Your role doesn't include these, so the app won't get them.
          </p>
        </section>
      ) : null}

      {nothingToGrant ? (
        <Button
          className={`${authAction} mt-7`}
          variant="outline"
          size="lg"
          disabled={decision.isPending}
          onClick={() => decision.mutate(null)}
        >
          Back to the app
        </Button>
      ) : (
        <div className="mt-7 grid grid-cols-2 gap-3">
          <Button
            className={authAction}
            variant="outline"
            size="lg"
            disabled={decision.isPending}
            onClick={() => decision.mutate(null)}
          >
            Deny
          </Button>
          <Button
            className={authAction}
            size="lg"
            disabled={
              decision.isPending ||
              !allowsEnough(
                consent.scopes.map((scope) => scope.id),
                chosen
              )
            }
            onClick={() => decision.mutate(chosen)}
          >
            {decision.isPending ? (
              <LoaderCircle className="animate-spin" />
            ) : null}
            {selfRegistered || workspaceAccess ? "Allow" : "Continue"}
          </Button>
        </div>
      )}
    </AuthShell>
  );
}
