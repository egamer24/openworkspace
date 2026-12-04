import { zodResolver } from "@hookform/resolvers/zod";
import {
  Button,
  DomainAddressInput,
  FieldError,
  Input,
  Label,
  responseJson,
  useConfirm,
  useDomainAddress,
} from "@open-workspace/core/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LoaderCircle, Trash2 } from "lucide-react";
import { useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import type { FieldNamesMarkedBoolean } from "react-hook-form";
import { toast } from "sonner";

import { isAliasTarget } from "../../shared/addresses";
import { mailApi } from "../lib/mail-api";
import { AddressAutoReply } from "./address-auto-reply";
import {
  AddressSectionsProvider,
  useAddressSections,
} from "./address-sections";
import { adminMailboxesQuery } from "./address-types";
import type { AdminMailbox, AdminTeam, AdminUser } from "./address-types";
import { ForwardDestinations } from "./forward-destinations";
import {
  addressForm,
  addressFormSchema,
  DeliveryFields,
  deliveryInput,
  forwardDestinations,
} from "./team-delivery";
import type { AddressForm } from "./team-delivery";
import { TeamSignature } from "./team-signature";

/** Whose address an editor edits: a team's, or a person's. */
export type AddressOwner =
  | { kind: "team"; team: AdminTeam }
  | { kind: "person"; user: AdminUser };

/** The address an editor saves: the one it opened, or a new one. */
type SaveTarget = { mailboxId: string } | { address: string };

type Save = {
  target: SaveTarget;
  submitted: AddressForm;
  /** The fields this admin changed, of an address they opened. */
  changed: Partial<FieldNamesMarkedBoolean<AddressForm>>;
};

/**
 * One address of a team or a person: its display name, how it delivers, and
 * the modules' sections (`ClientModule.teamAddress` or `userAddress`), which
 * save with "Save address" after the address.
 */
export function AddressEditor({
  owner,
  mailbox,
  siblings,
  domains,
  onDone,
}: {
  owner: AddressOwner;
  mailbox?: AdminMailbox;
  /** The owner's other addresses, which an alias may deliver into. */
  siblings: readonly AdminMailbox[];
  /** Mail domains new addresses may use, primary first. */
  domains: readonly string[];
  onDone: () => void;
}) {
  const queryClient = useQueryClient();

  const address = useDomainAddress(domains);
  const ownerName = owner.kind === "team" ? owner.team.name : owner.user.name;

  const { control, formState, handleSubmit, register, reset } = useForm({
    resolver: zodResolver(addressFormSchema),
    mode: "onChange",
    defaultValues: addressForm(ownerName, mailbox),
    // The compiler keeps register's refs, so a reset keeps them too.
    resetOptions: { keepFieldsRef: true },
  });

  const { dirtyFields, errors, isDirty, isValid } = formState;
  const delivery = useWatch({ control, name: "delivery" });
  const forwardTo = useWatch({ control, name: "forwardTo" });
  const sections = useAddressSections();

  // A section's error goes with it when the delivery hides it.
  const [sectionError, setSectionError] = useState<{
    message: string;
    delivery: AddressForm["delivery"];
  } | null>(null);

  // A new address always needs saving, a saved one only if changed.
  const addressDirty = !mailbox || isDirty;
  const idPrefix = `${owner.kind}-address-${mailbox?.id ?? "new"}`;
  const { confirm, dialog: confirmDialog } = useConfirm();

  const aliasTargets = siblings.filter(
    (other) => other.id !== mailbox?.id && isAliasTarget(other.delivery)
  );

  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: adminMailboxesQuery.queryKey }),
      queryClient.invalidateQueries({ queryKey: ["mailboxes"] }),
      // A person's first mailbox is their sign-in too.
      queryClient.invalidateQueries({ queryKey: ["admin-state"] }),
    ]);
  }

  async function saveAddress({ target, submitted, changed }: Save) {
    if ("mailboxId" in target) {
      // Only what this admin changed, so another's change meanwhile stays;
      // the delivery's fields go together.
      // JSON leaves the undefined (unchanged) fields out.
      const changedDelivery =
        changed.delivery ||
        changed.aliasOf ||
        changed.forwardTo ||
        changed.catchAll
          ? deliveryInput(submitted)
          : undefined;

      await responseJson(
        await mailApi.api.admin.mailboxes[":id"].$patch({
          param: { id: target.mailboxId },
          json: {
            displayName: changed.displayName
              ? submitted.displayName
              : undefined,
            listPosting: changed.listPosting
              ? submitted.listPosting
              : undefined,
            delivery: changedDelivery?.delivery,
            aliasOf: changedDelivery?.aliasOf,
            forwardTo: changedDelivery?.forwardTo,
            catchAll: changedDelivery?.catchAll,
          },
        })
      );

      return;
    }

    await responseJson(
      await mailApi.api.admin.mailboxes.$post({
        json: {
          address: target.address,
          displayName: submitted.displayName,
          ownerUserId: owner.kind === "person" ? owner.user.id : null,
          teamId: owner.kind === "team" ? owner.team.id : null,
          listPosting: submitted.listPosting,
          ...deliveryInput(submitted),
        },
      })
    );
  }

  // The address first, then each module section with changes; the editor
  // closes only if all of them were saved.
  const save = useMutation({
    mutationFn: async (input: Save) => {
      setSectionError(null);

      if (addressDirty) {
        await saveAddress(input);
        reset(input.submitted);
      }

      try {
        await sections.save();
      } catch (error) {
        // The address may be saved already: show it, keep the editor open.
        await refresh();
        throw error;
      }
    },
    onSuccess: async () => {
      toast.success(mailbox ? "Address updated" : "Address added");
      await refresh();
      onDone();
    },
    onError: (error, { submitted }) => {
      setSectionError({
        message: error.message,
        delivery: submitted.delivery,
      });
      toast.error(error.message);
    },
  });

  const remove = useMutation({
    mutationFn: async (mailboxId: string) =>
      responseJson(
        await mailApi.api.admin.mailboxes[":id"].$delete({
          param: { id: mailboxId },
        })
      ),
    onSuccess: async () => {
      toast.success("Address deleted");
      await refresh();
      onDone();
    },
    onError: (error) => toast.error(error.message),
  });

  const submit = handleSubmit(async (submitted) => {
    const target: SaveTarget | null = mailbox
      ? { mailboxId: mailbox.id }
      : address.address
        ? { address: address.address }
        : null;

    if (!target) return;

    if (
      mailbox?.delivery === "inbox" &&
      submitted.delivery !== "inbox" &&
      !(await confirm({
        title: `Stop keeping mail at ${mailbox.address}?`,
        description:
          submitted.delivery === "list"
            ? "New mail goes to each member's own mailbox, and the mail already here is no longer shown."
            : "New mail goes elsewhere, and the mail already here is no longer shown.",
        action: "Change delivery",
      }))
    ) {
      return;
    }

    save.mutate({ target, submitted, changed: { ...dirtyFields } });
  });

  const aliases = mailbox
    ? siblings.filter((other) => other.aliasOf === mailbox.id)
    : [];

  const sectionAddress = mailbox
    ? {
        mailboxId: mailbox.id,
        address: mailbox.address,
        displayName: mailbox.displayName,
        // The form's choices, so a section can follow them at once.
        delivery,
        forwardTo: delivery === "forward" ? forwardDestinations(forwardTo) : [],
      }
    : null;

  return (
    // A nested form would submit the surrounding editor; this one stands alone in the DOM tree.
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Enter in a field submits this group, as in a form
    <div
      role="group"
      inert={save.isPending}
      aria-label={mailbox ? `Edit ${mailbox.address}` : "New address"}
      className="bg-surface space-y-4 px-3.5 py-4"
      onKeyDown={(event) => {
        if (
          event.key === "Enter" &&
          event.target instanceof HTMLInputElement &&
          !event.target.closest("[data-module-section]")
        ) {
          event.stopPropagation();
          void submit(event);
        }
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor={`${idPrefix}-address`}>Address</Label>
          {mailbox ? (
            <Input
              id={`${idPrefix}-address`}
              value={mailbox.address}
              readOnly
              disabled
            />
          ) : (
            <DomainAddressInput
              id={`${idPrefix}-address`}
              field={address}
              placeholder={owner.kind === "team" ? owner.team.slug : "name"}
              required
            />
          )}
        </div>
        <div className="space-y-2">
          <Label htmlFor={`${idPrefix}-name`}>Display name</Label>
          <Input id={`${idPrefix}-name`} {...register("displayName")} />
          <FieldError errors={[errors.displayName]} />
        </div>
      </div>
      <DeliveryFields
        idPrefix={idPrefix}
        owner={owner.kind}
        control={control}
        aliasTargets={aliasTargets}
        domain={mailbox?.domain ?? address.domain}
        fixed={Boolean(mailbox?.isPrimary)}
      />
      {sectionAddress ? (
        <AddressSectionsProvider sections={sections}>
          {/* Enter in a section doesn't save the address. */}
          {owner.kind === "team" ? (
            <div data-module-section className="contents">
              <TeamSignature
                address={{ ...sectionAddress, teamId: owner.team.id }}
              />
              <AddressAutoReply
                address={{ ...sectionAddress, teamId: owner.team.id }}
              />
              <ForwardDestinations
                address={{ ...sectionAddress, teamId: owner.team.id }}
              />
            </div>
          ) : (
            <div data-module-section className="contents">
              <AddressAutoReply
                address={{
                  ...sectionAddress,
                  userId: owner.user.id,
                  isPrimary: Boolean(mailbox?.isPrimary),
                }}
              />
              <ForwardDestinations
                address={{
                  ...sectionAddress,
                  userId: owner.user.id,
                  isPrimary: Boolean(mailbox?.isPrimary),
                }}
              />
            </div>
          )}
        </AddressSectionsProvider>
      ) : null}
      {sectionError?.delivery === delivery ? (
        <FieldError>{sectionError.message}</FieldError>
      ) : null}
      <div className="flex items-center gap-2">
        {mailbox && !mailbox.isPrimary ? (
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={remove.isPending}
            onClick={async () => {
              const keepsMail = mailbox.delivery === "inbox";

              const confirmed = await confirm({
                title: `Delete ${mailbox.address}?`,
                description: [
                  "The address stops receiving mail.",
                  keepsMail
                    ? owner.kind === "person"
                      ? `All of its mail is deleted for ${owner.user.name}.`
                      : "All of its mail is deleted."
                    : null,
                  aliases.length
                    ? `Its aliases are deleted too: ${aliases.map((alias) => alias.address).join(", ")}.`
                    : null,
                  keepsMail || aliases.length ? "This cannot be undone." : null,
                ]
                  .filter(Boolean)
                  .join(" "),
                action: "Delete address",
                destructive: true,
              });

              if (confirmed) remove.mutate(mailbox.id);
            }}
          >
            <Trash2 /> Delete
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="ml-auto"
          onClick={onDone}
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={
            save.isPending ||
            !isValid ||
            (!mailbox && !address.address) ||
            (!addressDirty && !sections.dirty)
          }
          onClick={(event) => void submit(event)}
        >
          {save.isPending ? <LoaderCircle className="animate-spin" /> : null}
          {mailbox ? "Save address" : "Add address"}
        </Button>
      </div>
      {confirmDialog}
    </div>
  );
}
