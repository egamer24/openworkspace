import type { WebhookEventType } from "../../shared/webhooks";
import type { api, SuccessfulResponse } from "../lib/api";

type AdminStateResponse = SuccessfulResponse<
  Awaited<ReturnType<typeof api.api.admin.state.$get>>
>;

export type AdminUser = AdminStateResponse["users"][number];

export type AdminPermission =
  AdminStateResponse["availablePermissions"][number];

export type InvitationInput = {
  name: string;
  email: string;
};

export type UpdateUserInput = Parameters<
  (typeof api.api.admin.users)[":id"]["$patch"]
>[0]["json"];

export type AdminTeam = AdminStateResponse["teams"][number];

export type AdminTeamMember = AdminTeam["members"][number];

export type AdminTeamPermission = AdminStateResponse["teamPermissions"][number];

export type AdminOidcClient = AdminStateResponse["oidcClients"][number];

export type AdminSamlApplication =
  AdminStateResponse["samlApplications"][number];

export type AdminSamlProvider = AdminStateResponse["samlProvider"];

export type AdminOidcProvider = AdminStateResponse["oidcProvider"];

export type SamlMetadataDraft = SuccessfulResponse<
  Awaited<
    ReturnType<
      (typeof api.api.admin)["saml-applications"]["parse-metadata"]["$post"]
    >
  >
>["draft"];

type AdminSamlApplicationDetailsResponse = SuccessfulResponse<
  Awaited<
    ReturnType<(typeof api.api.admin)["saml-applications"][":id"]["$get"]>
  >
>;

export type AdminSamlApplicationDetails = AdminSamlApplication &
  Pick<AdminSamlApplicationDetailsResponse, "spSigningCertificate">;

type AdminWebhooksResponse = SuccessfulResponse<
  Awaited<ReturnType<typeof api.api.admin.webhooks.$get>>
>;

export type AdminWebhook = AdminWebhooksResponse["webhooks"][number];

export type AdminWebhookDelivery = AdminWebhooksResponse["deliveries"][number];

export type AdminWebhookResources = AdminWebhooksResponse["resources"];

export type WebhookInput = {
  name: string;
  url: string;
  events: WebhookEventType[];
  /** For events about a resource (a mailbox's mail): the ones it gets them for. */
  resourceIds: string[];
  enabled: boolean;
};
