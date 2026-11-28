import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, ExternalLink, LoaderCircle } from "lucide-react";
import { useId, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";

import { buttonVariants, Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { RadioCard, RadioGroup } from "../components/ui/radio-group";
import { api, responseJson } from "../lib/api";
import { setFields } from "../lib/form";
import {
  adminPanelClass,
  AdminPanelBody,
  AdminPanelFooter,
  AdminPanelHeader,
} from "./admin-panel";
import {
  SamlAdvancedFields,
  SamlConnectionFields,
  samlInputFromMetadata,
  SamlMetadataImport,
} from "./saml-app-fields";
import {
  AdvancedSection,
  Field,
  OidcAdvancedFields,
  OidcRedirectField,
  OidcScopesField,
  WhoCanSignIn,
} from "./sso-app-fields";
import {
  newOidcApp,
  newSamlApp,
  oidcAppSchema,
  oidcPayload,
  samlAppSchema,
  samlPayload,
  saveProblems,
  testSignIn,
} from "./sso-app-model";
import type { OidcAppInput, SamlAppInput } from "./sso-app-model";
import {
  OidcProviderDetails,
  SamlProviderDetails,
} from "./sso-provider-details";
import type { AdminOidcProvider, AdminSamlProvider, AdminTeam } from "./types";

type Protocol = "oidc" | "saml";

type Created =
  | { protocol: "oidc"; id: string }
  | { protocol: "saml"; id: string };

const protocols: {
  value: Protocol;
  label: string;
  description: string;
}[] = [
  {
    value: "oidc",
    label: "OpenID Connect (OIDC, OAuth)",
    description:
      "The app's SSO settings ask for a client ID and secret, an issuer, or a discovery URL.",
  },
  {
    value: "saml",
    label: "SAML",
    description:
      "The app's SSO settings mention SAML, an entity ID, an ACS URL, metadata, or a certificate.",
  },
];

/**
 * Adding an app: say how it signs people in and fill in what it shows on its
 * SSO settings page, then give it this workspace's values.
 */
export function SsoAppWizard({
  oidcProvider,
  samlProvider,
  teams,
  onSecret,
  onFinished,
}: {
  oidcProvider: AdminOidcProvider;
  samlProvider: AdminSamlProvider;
  teams: AdminTeam[];
  /** A new OIDC app's secret, to be shown once. */
  onSecret: (secret: string) => void;
  onFinished: (id: string) => void;
}) {
  const queryClient = useQueryClient();
  const protocolLabel = useId();
  const [protocol, setProtocol] = useState<Protocol | null>(null);

  const oidcForm = useForm<OidcAppInput>({
    resolver: zodResolver(oidcAppSchema),
    defaultValues: newOidcApp(),
  });

  const samlForm = useForm<SamlAppInput>({
    resolver: zodResolver(samlAppSchema),
    defaultValues: newSamlApp(),
  });

  const oidc = useWatch({
    control: oidcForm.control,
    compute: (values: OidcAppInput) => ({ ...values }),
  });

  const saml = useWatch({
    control: samlForm.control,
    compute: (values: SamlAppInput) => ({ ...values }),
  });

  const setOidc = (patch: Partial<OidcAppInput>) =>
    setFields(oidcForm.setValue, patch);

  const setSaml = (patch: Partial<SamlAppInput>) =>
    setFields(samlForm.setValue, patch);

  const [created, setCreated] = useState<Created | null>(null);

  const name = protocol === "saml" ? saml.name : oidc.name;
  const label = name.trim() || "the app";

  const create = useMutation({
    mutationFn: async () => {
      if (protocol === "oidc") {
        const result = await responseJson(
          await api.api.admin["oidc-clients"].$post({ json: oidcPayload(oidc) })
        );

        if (result.clientSecret) onSecret(result.clientSecret);

        return { protocol: "oidc", id: result.clientId } satisfies Created;
      }

      const result = await responseJson(
        await api.api.admin["saml-applications"].$post({
          json: samlPayload(saml),
        })
      );

      return { protocol: "saml", id: result.applicationId } satisfies Created;
    },
    onSuccess: async (result) => {
      setCreated(result);
      toast.success(`${label} added`);
      await queryClient.invalidateQueries({ queryKey: ["admin-state"] });
    },
    onError: (error) => toast.error(error.message),
  });

  const problems = protocol
    ? protocol === "oidc"
      ? saveProblems(oidcAppSchema, oidc)
      : saveProblems(samlAppSchema, saml)
    : ["Choose how the app signs people in"];

  const submit =
    protocol === "saml"
      ? samlForm.handleSubmit(() => create.mutate())
      : oidcForm.handleSubmit(() => create.mutate());

  if (created) {
    const launchUrl =
      created.protocol === "saml" && samlProvider.entityId
        ? new URL(
            `/saml/launch/${created.id}`,
            samlProvider.entityId
          ).toString()
        : null;

    const test = testSignIn({
      appUrls:
        created.protocol === "oidc"
          ? oidcPayload(oidc).redirectUris
          : [saml.acsUrl],
      launchUrl,
      allowIdpInitiated: saml.allowIdpInitiated,
    });

    return (
      <div className="max-w-3xl space-y-5">
        {created.protocol === "oidc" ? (
          <OidcProviderDetails
            provider={oidcProvider}
            clientId={created.id}
            clientType={oidc.clientType}
          />
        ) : (
          <SamlProviderDetails provider={samlProvider} />
        )}
        <section className={adminPanelClass}>
          <AdminPanelHeader
            title="Then test sign-in"
            description={`After saving these in ${label}, check that it signs people in.`}
          />
          <AdminPanelBody>
            <TestSignInPanel test={test} appLabel={label} />
          </AdminPanelBody>
          <AdminPanelFooter>
            <Button onClick={() => onFinished(created.id)}>
              Open app settings
            </Button>
          </AdminPanelFooter>
        </section>
      </div>
    );
  }

  return (
    <section className={`${adminPanelClass} max-w-3xl`}>
      <AdminPanelHeader
        title="Add an app"
        description="Open the app's single sign-on (SSO) settings next to this page; you will copy values both ways."
      />
      <AdminPanelBody className="space-y-6">
        <div className="min-w-0">
          <p
            id={protocolLabel}
            className="text-foreground/85 mb-1 text-[0.8125rem] font-semibold"
          >
            How does the app sign people in?
          </p>
          <p className="text-muted-foreground mb-2.5 text-xs leading-5">
            Look at the words on the app's SSO settings page. If it offers both,
            pick OpenID Connect.
          </p>
          <RadioGroup
            className="sm:grid-cols-2"
            aria-labelledby={protocolLabel}
            value={protocol}
            onValueChange={(value) => setProtocol(value)}
          >
            {protocols.map((option) => (
              <RadioCard key={option.value} value={option.value}>
                <span>
                  <span className="block text-sm font-semibold">
                    {option.label}
                  </span>
                  <span className="text-muted-foreground block text-xs leading-5">
                    {option.description}
                  </span>
                </span>
              </RadioCard>
            ))}
          </RadioGroup>
        </div>

        {protocol ? (
          <Field
            id="sso-app-name"
            label="Name"
            help="Shown to people on the sign-in and consent screens."
          >
            <Input
              id="sso-app-name"
              value={name}
              onChange={(event) =>
                protocol === "oidc"
                  ? setOidc({ name: event.target.value })
                  : setSaml({ name: event.target.value })
              }
            />
          </Field>
        ) : null}

        {protocol === "oidc" ? (
          <>
            <OidcRedirectField
              id="sso-redirect-uri"
              value={oidc.redirectUri}
              onChange={(redirectUri) => setOidc({ redirectUri })}
            />
            <OidcScopesField
              value={oidc.allowedScopes}
              onChange={(allowedScopes) => setOidc({ allowedScopes })}
            />
            <WhoCanSignIn
              teams={teams}
              value={oidc.accessTeams}
              sendTeams={oidc.allowedScopes.includes("groups")}
              onChange={(accessTeams) => setOidc({ accessTeams })}
            />
            <AdvancedSection>
              <OidcAdvancedFields
                input={oidc}
                creating
                onChange={(patch) => setOidc(patch)}
              />
            </AdvancedSection>
          </>
        ) : null}

        {protocol === "saml" ? (
          <>
            <SamlMetadataImport
              onImported={(draft) =>
                setSaml(samlInputFromMetadata(saml, draft))
              }
            />
            <SamlConnectionFields
              input={saml}
              onChange={(patch) => setSaml(patch)}
            />
            <WhoCanSignIn
              teams={teams}
              value={saml.accessTeams}
              sendTeams={Boolean(saml.groupsAttributeName.trim())}
              sendTeamsHelp={`They go in the "${saml.groupsAttributeName.trim() || "groups"}" attribute.`}
              onSendTeamsChange={(on) =>
                setSaml({ groupsAttributeName: on ? "groups" : "" })
              }
              onChange={(accessTeams) => setSaml({ accessTeams })}
            />
            <AdvancedSection>
              <SamlAdvancedFields
                input={saml}
                onChange={(patch) => setSaml(patch)}
              />
            </AdvancedSection>
          </>
        ) : null}
      </AdminPanelBody>
      <AdminPanelFooter>
        <SaveProblems problems={problems} />
        <Button
          disabled={problems.length > 0 || create.isPending}
          onClick={(event) => void submit(event)}
        >
          {create.isPending ? (
            <LoaderCircle className="animate-spin" />
          ) : (
            <Check />
          )}
          Add app
        </Button>
      </AdminPanelFooter>
    </section>
  );
}

export function TestSignInPanel({
  test,
  appLabel,
}: {
  test: ReturnType<typeof testSignIn>;
  appLabel: string;
}) {
  if (!test) {
    return (
      <p className="text-muted-foreground text-sm">
        Open {appLabel} and choose its single sign-on option to try it.
      </p>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-3">
      <a
        className={buttonVariants({ variant: "default" })}
        href={test.url}
        target="_blank"
        rel="noreferrer"
      >
        <ExternalLink /> Test sign-in
      </a>
      <p className="text-muted-foreground min-w-0 flex-1 text-xs leading-5">
        {test.hint}
      </p>
    </div>
  );
}

/** Says why a button is disabled instead of leaving it greyed out silently. */
export function SaveProblems({
  problems,
  prefix = "To continue",
}: {
  problems: string[];
  prefix?: string;
}) {
  if (problems.length === 0) return null;

  return (
    <p
      className="text-muted-foreground min-w-0 flex-1 text-xs leading-5"
      role="status"
    >
      {prefix}: {problems.join("; ")}.
    </p>
  );
}
