import { preloadable } from "@open-workspace/core/ui";
import type {
  ClientModule,
  TeamAddress,
  UserAddress,
} from "@open-workspace/core/ui";
import {
  Archive,
  Mail,
  MonitorSmartphone,
  PenLine,
  Plane,
  Send,
  ShieldBan,
} from "lucide-react";
import { lazy, Suspense } from "react";

import { MAIL_ROUTE } from "../shared/mail-path";
import { EMAIL_MODULE } from "../shared/module";
import { MANAGE_BLOCKED_SENDERS } from "../shared/permissions";
import { emailWebhookEvents } from "../shared/webhooks";
import { ForwardDestinations } from "./admin/forward-destinations";
import { prefetchMail } from "./mail/mail-prefetch";
import { loadSanitizer, mailboxesQuery } from "./mail/mail-queries";
import { seedMail } from "./mail/mail-seed";
import {
  adminBlockedSendersQuery,
  autoReplyMailboxesQuery,
  mailArchiveQuery,
  signatureQuery,
} from "./settings/settings-queries";

import "./mail/mail-layout.css";

/** Mail's part of the browser app; `Email()` in alchemy/index.ts points the build here. */

const mailboxRoute = preloadable(() =>
  import("./mail/mailbox-route").then((module) => module.MailboxRoute)
);

const mailBackground = preloadable(() =>
  import("./mail/mail-background").then((module) => module.MailBackground)
);

const MailboxRoute = mailboxRoute.Component;

const TeamSignature = lazy(() =>
  import("./admin/team-signature").then((module) => ({
    default: module.TeamSignature,
  }))
);

// Core renders team address sections without a Suspense boundary of their own.
function TeamSignatureSection({ address }: { address: TeamAddress }) {
  return (
    <Suspense fallback={null}>
      <TeamSignature address={address} />
    </Suspense>
  );
}

const AddressAutoReply = lazy(() =>
  import("./admin/address-auto-reply").then((module) => ({
    default: module.AddressAutoReply,
  }))
);

function AddressAutoReplySection({
  address,
}: {
  address: TeamAddress | UserAddress;
}) {
  return (
    <Suspense fallback={null}>
      <AddressAutoReply address={address} />
    </Suspense>
  );
}

const MailNotifications = lazy(() =>
  import("./settings/mail-notifications").then((module) => ({
    default: module.MailNotifications,
  }))
);

const mail: ClientModule = {
  name: EMAIL_MODULE,
  home: { label: "mail", Component: MailboxRoute },
  app: { label: "Mail", Icon: Mail, path: "/" },
  routes: [{ path: MAIL_ROUTE, Component: MailboxRoute }],
  settings: [
    {
      id: "signature",
      label: "Signature",
      description: "Added to messages you send from your own mailboxes.",
      Icon: PenLine,
      ...preloadable(() =>
        import("./settings/signature-page").then(
          (module) => module.SignatureSettings
        )
      ),
      prefetch: (queryClient) => {
        void queryClient.prefetchQuery(signatureQuery);
        void queryClient.prefetchQuery(mailboxesQuery());
      },
    },
    {
      id: "auto-reply",
      label: "Auto-reply",
      description: "Answer incoming mail automatically while you're away.",
      Icon: Plane,
      ...preloadable(() =>
        import("./settings/auto-reply-page").then(
          (module) => module.AutoReplySettings
        )
      ),
      prefetch: (queryClient) =>
        void queryClient.prefetchQuery(autoReplyMailboxesQuery),
    },
    {
      id: "mail-apps",
      label: "Mail apps",
      description: "Connect a JMAP mail app with your account.",
      Icon: MonitorSmartphone,
      ...preloadable(() =>
        import("./settings/mail-apps-page").then(
          (module) => module.MailAppsSettings
        )
      ),
      prefetch: (queryClient) =>
        void queryClient.prefetchQuery(mailboxesQuery()),
    },
  ],
  admin: [
    {
      id: "blocked-senders",
      label: "Blocked senders",
      Icon: ShieldBan,
      permission: MANAGE_BLOCKED_SENDERS,
      title: "Blocked senders",
      description:
        "Addresses and domains blocked for every mailbox in the workspace.",
      ...preloadable(() =>
        import("./admin/blocked-senders").then(
          (module) => module.BlockedSenders
        )
      ),
      prefetch: (queryClient) =>
        void queryClient.prefetchQuery(adminBlockedSendersQuery),
    },
    {
      id: "mail-archive",
      label: "Mail archive",
      Icon: Archive,
      // Administrators only, like Backups.
      title: "Mail archive",
      description:
        "A write-once copy of every message the workspace receives and sends.",
      ...preloadable(() =>
        import("./admin/mail-archive").then((module) => module.MailArchive)
      ),
      prefetch: (queryClient) =>
        void queryClient.prefetchQuery(mailArchiveQuery),
    },
  ],
  teamAddress: [
    { id: "signature", Component: TeamSignatureSection },
    { id: "auto-reply", Component: AddressAutoReplySection },
    // A forward's destinations, Confirmed or Waiting, in both address editors.
    { id: "forward-destinations", Component: ForwardDestinations },
  ],
  userAddress: [
    { id: "auto-reply", Component: AddressAutoReplySection },
    { id: "forward-destinations", Component: ForwardDestinations },
  ],
  notifications: [{ id: "mailboxes", Component: MailNotifications }],
  shareTargets: [
    {
      id: "email.new-message",
      label: "New message",
      Icon: Send,
      accepts: { files: ["*/*"], text: true },
      open: async (shared, app) =>
        (await import("./mail/shared-compose")).composeShared(shared, app),
    },
  ],
  personErasure:
    "Their mailboxes with all their mail, their drafts and signature are deleted.",
  webhookEvents: emailWebhookEvents,
  background: mailBackground.Component,
  preload: async () => {
    // Message bodies need the sanitizer (DOMPurify); the screen need not wait for it.
    loadSanitizer().catch((error) =>
      console.warn("Could not preload the sanitizer", error)
    );

    await Promise.all([mailboxRoute.preload(), mailBackground.preload()]);
  },
  seed: seedMail,
  prefetch: prefetchMail,
};

export default mail;
