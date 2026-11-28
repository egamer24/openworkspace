import { useMutation } from "@tanstack/react-query";
import { LoaderCircle, UserPlus } from "lucide-react";
import { useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";

import {
  DomainAddressInput,
  useDomainAddress,
} from "../components/domain-address-input";
import { Button } from "../components/ui/button";
import { Field, FieldGroup, FieldLabel } from "../components/ui/field";
import { Input } from "../components/ui/input";
import { api, responseJson } from "../lib/api";
import { AccessLink } from "./access-link";
import {
  adminPanelClass,
  AdminPanelBody,
  AdminPanelFooter,
  AdminPanelHeader,
} from "./admin-panel";
import type { InvitationInput } from "./types";

export function InviteForm({
  domains,
  onInvited,
}: {
  /** Mail domains new addresses may use, primary first. */
  domains: readonly string[];
  onInvited: () => void;
}) {
  const { control, handleSubmit, register } = useForm({
    defaultValues: { name: "" },
  });

  const email = useDomainAddress(domains);

  const currentName = useWatch({ control, name: "name" });

  const invite = useMutation({
    mutationFn: async (input: InvitationInput) =>
      responseJson(await api.api.admin.invitations.$post({ json: input })),
    onSuccess: onInvited,
    onError: (error) => toast.error(error.message),
  });

  const submit = handleSubmit(({ name }) => {
    if (email.address) invite.mutate({ name, email: email.address });
  });

  return (
    <>
      <form className={adminPanelClass} onSubmit={submit}>
        <AdminPanelHeader
          Icon={UserPlus}
          title="Invite a person"
          description="They receive a one-time link to register a passkey."
        />
        <AdminPanelBody>
          <FieldGroup className="grid gap-4 sm:grid-cols-2">
            <Field>
              <FieldLabel className="sr-only" htmlFor="invite-name">
                Name
              </FieldLabel>
              <Input
                id="invite-name"
                placeholder="Full name"
                required
                {...register("name")}
              />
            </Field>
            <Field>
              <FieldLabel className="sr-only" htmlFor="invite-email">
                Personal mailbox
              </FieldLabel>
              <DomainAddressInput
                id="invite-email"
                field={email}
                placeholder="name"
                required
              />
            </Field>
          </FieldGroup>
        </AdminPanelBody>
        <AdminPanelFooter>
          <Button type="submit" disabled={invite.isPending || !email.address}>
            {invite.isPending ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <UserPlus />
            )}
            Invite
          </Button>
        </AdminPanelFooter>
      </form>
      {invite.isSuccess &&
        invite.variables.email === email.address &&
        invite.variables.name === currentName && (
          <AccessLink
            key={invite.data.accessLink.url}
            kind="invitation"
            recipient={invite.variables.email}
            url={invite.data.accessLink.url}
          />
        )}
    </>
  );
}
