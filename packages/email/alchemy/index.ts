import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

import * as Cloudflare from "@alchemy.run/cloudflare";
import { TagRecord } from "@open-workspace/core/alchemy";
import type { WorkspaceModuleInfra } from "@open-workspace/core/alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { Random } from "alchemy/Random";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { getDomain } from "tldts";
import { z } from "zod";

import {
  EMAIL_MODULE,
  emailClasses,
  emailQueueRoles,
  JMAP_PATH,
} from "../shared/module.ts";
import { pdfjsAssetFolders, pdfjsAssetPath } from "../shared/pdfjs-assets.ts";
import { reportUris } from "./report-records.ts";
import type { DmarcPolicy } from "./report-records.ts";

/** The package root, one up from alchemy/. */
const packageDir = resolve(import.meta.dirname, "..");

/** gotenberg/gotenberg:8.37.0, the multi-platform index. */
const officePreviewImage =
  "docker.io/gotenberg/gotenberg@sha256:f29984bd1e226bf1b93ba90af06000afa8b315853e99d27b9aaa41b93f15c769";

const PackageManifest = z.object({ version: z.string().min(1) });

/** The PDF.js resources the viewer requests by filename, copied into the browser app. */
function pdfjsAssets() {
  const pdfjsDir = dirname(
    createRequire(import.meta.url).resolve("pdfjs-dist/package.json")
  );

  const { version } = PackageManifest.parse(
    JSON.parse(readFileSync(join(pdfjsDir, "package.json"), "utf-8"))
  );

  return Object.values(pdfjsAssetFolders).map((folder) => ({
    from: join(pdfjsDir, folder),
    to: pdfjsAssetPath(version, folder),
  }));
}

/** Email Sending events that update delivery status in the app. */
const deliveryEvents = [
  "message.delivered",
  "message.bounced",
  "message.deferred",
  "message.complained",
  "message.failed",
  "message.rejected",
];

export type EmailInfraProps = {
  /**
   * Days a conversation stays in Trash or Spam before it is deleted
   * permanently. Spam defaults to 30; Trash, or a folder set to null, keeps
   * mail until someone empties it.
   */
  retention?: { trash?: number | null; spam?: number | null };
  /**
   * A write-once copy of every received and sent message in a separate R2
   * bucket whose lock rule keeps each object `years` after it is written
   * (worker/mail/archive.ts, docs/configuration.md). Off by default.
   */
  archive?: { years: number };
  /**
   * MTA-STS (RFC 8461) on each domain: senders that honor it (Gmail,
   * Microsoft) deliver to it only over TLS, to Email Routing's servers, so
   * no one between can read or redirect the mail. The policy is Cloudflare's
   * for Email Routing, served at `mta-sts.<domain>`. Senders send daily TLS
   * reports (TLS-RPT, RFC 8460) to `tls-reports@<domain>`, which
   * Administration → Delivery reports shows, and to `reports` too, an
   * address or `https:` URL, if given. On by default; `false` turns it off
   * (docs/configuration.md#mta-sts).
   */
  mtaSts?: false | { reports?: string };
  /**
   * Each domain's DMARC record (`_dmarc`), written into the one it has:
   * daily reports on who sent as it go to `dmarc-reports@<domain>`, which
   * Administration → Delivery reports shows, and to `reports` too, if
   * given. `policy` sets what receivers do with mail that fails DMARC;
   * without it, the record keeps its own, or a new one says `none` (report
   * only). On by default; `false` turns it off
   * (docs/configuration.md#dmarc).
   */
  dmarc?: false | { policy?: DmarcPolicy; reports?: string };
};

/** Cloudflare's MTA-STS policy record for Email Routing, which a domain's `_mta-sts` names. */
const EMAIL_ROUTING_MTA_STS = "_mta-sts.mx.cloudflare.net";

/** Optional secrets the module reads, bound when set in the environment or `.env`. */
const emailSecrets = [
  // Spamhaus Data Query Service key, for blocklist checks.
  "SPAMHAUS_DQS_KEY",
  // Email Routing's API (worker/mail/email-routing.ts). Deployed, `Email()`
  // mints and binds them; under `alchemy dev` they're bound only when set,
  // as the stack tests do for their fake API.
  "EMAIL_ROUTING_ACCOUNT_ID",
  "EMAIL_ROUTING_API_TOKEN",
] as const;

function emailResources() {
  return {
    officePreviews: Cloudflare.Queues.Queue("OfficePreviews", {}),
    pushNotifications: Cloudflare.Queues.Queue("PushNotifications", {}),
    deliveryEvents: Cloudflare.Queues.Queue("DeliveryEvents", {}),
  };
}

/**
 * The mail bucket. Browsers upload attachments to it and download them from
 * it with presigned URLs, so its CORS lets the app's origin PUT, GET and
 * HEAD. Under `alchemy dev` the app and the local S3 endpoint share an
 * origin, so the local bucket needs none.
 */
const mailStorage = (origin: string, dev: boolean) => {
  const props: Cloudflare.R2.BucketProps = {
    // Uploads that were never sent.
    lifecycleRules: [
      {
        id: "expire-composer-uploads",
        prefix: "composer-uploads/",
        deleteObjectsTransition: {
          condition: { type: "Age", maxAge: 7 * 24 * 60 * 60 },
        },
      },
    ],
  };

  if (!dev) {
    props.cors = [
      {
        id: "direct-transfers",
        allowedOrigins: [origin],
        allowedMethods: ["GET", "PUT", "HEAD"],
        allowedHeaders: ["Content-Type"],
        maxAgeSeconds: 3600,
      },
    ];
  }

  return Cloudflare.R2.Bucket("MailStorage", props);
};

/**
 * An account API token that may only manage Email Routing destination
 * addresses, for forwards (worker/mail/email-routing.ts), and its account.
 * Minted when deployed; `alchemy dev` has no Email Routing to call.
 */
const emailRoutingToken = () =>
  Effect.gen(function* () {
    const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;

    const token = yield* Cloudflare.ApiToken.AccountApiToken(
      "EmailRoutingToken",
      {
        policies: [
          {
            effect: "allow",
            permissionGroups: ["Email Routing Addresses Write"],
            resources: { [`com.cloudflare.api.account.${accountId}`]: "*" },
          },
        ],
      }
    );

    return {
      EMAIL_ROUTING_ACCOUNT_ID: token.accountId,
      EMAIL_ROUTING_API_TOKEN: token.value,
    };
  });

/** `Email({ retention })` in days, bound only for folders that delete mail. */
type RetentionEnv = {
  TRASH_RETENTION_DAYS?: string;
  SPAM_RETENTION_DAYS?: string;
};

function retentionEnv({
  trash = null,
  spam = 30,
}: EmailInfraProps["retention"] = {}) {
  const env: RetentionEnv = {};

  for (const [name, days] of [
    ["TRASH_RETENTION_DAYS", trash],
    ["SPAM_RETENTION_DAYS", spam],
  ] as const) {
    if (days === null) continue;

    if (!Number.isInteger(days) || days < 1) {
      throw new Error(
        `Email({ retention }) takes whole days of 1 or more, not ${days}`
      );
    }

    env[name] = String(days);
  }

  return env;
}

/** The mail archive's bucket and its lock period, bound only with `archive`. */
type ArchiveEnv = {
  MAIL_ARCHIVE?: ReturnType<typeof Cloudflare.R2.Bucket>;
  MAIL_ARCHIVE_YEARS?: string;
};

const SECONDS_PER_YEAR = 365.25 * 24 * 60 * 60;

/**
 * The archive bucket, declared with its lock rule: R2 refuses to delete or
 * overwrite an object until it is `years` old. Changing `years` and
 * deploying changes the rule, and with it the lock on objects already
 * written. Dropping `archive` leaves the bucket, its objects and its rule
 * as they are (retained): Alchemy stops tracking it, and nothing is deleted.
 * Under `alchemy dev` (and the stack tests) the local bucket goes as usual.
 */
function archiveEnv(archive: EmailInfraProps["archive"], dev: boolean) {
  const env: ArchiveEnv = {};

  if (!archive) return env;

  if (!Number.isInteger(archive.years) || archive.years < 1) {
    throw new Error(
      `Email({ archive }) takes whole years of 1 or more, not ${archive.years}`
    );
  }

  env.MAIL_ARCHIVE = Cloudflare.R2.Bucket("MailArchive", {
    locks: [
      {
        id: "mail-archive-retention",
        enabled: true,
        prefix: "",
        condition: {
          type: "Age",
          maxAgeSeconds: Math.ceil(archive.years * SECONDS_PER_YEAR),
        },
      },
    ],
  }).pipe(RemovalPolicy.retain(!dev));
  env.MAIL_ARCHIVE_YEARS = String(archive.years);

  return env;
}

/** The module's Worker bindings; the Worker's `Env` is derived from them (`EmailEnv`). */
const emailEnv = (
  props: EmailInfraProps,
  resources: ReturnType<typeof emailResources>,
  origin: string
) =>
  Effect.gen(function* () {
    const alchemy = yield* Effect.serviceOption(AlchemyContext);
    const dev = Option.isSome(alchemy) && alchemy.value.dev;
    // Signs the remote image proxy's tokens; minted once, kept in state.
    const remoteKey = yield* Random("MailRemoteKey", { bytes: 32 });
    const bucket = mailStorage(origin, dev);

    const emailRouting: Partial<
      Effect.Success<ReturnType<typeof emailRoutingToken>>
    > = dev ? {} : yield* emailRoutingToken();

    return {
      /**
       * S3 credentials for the mail bucket alone, as JSON, for presigned
       * attachment transfers: from an API token Alchemy mints when
       * deployed, the local S3 endpoint under `alchemy dev`.
       */
      MAIL_S3: Cloudflare.R2.S3Credentials(bucket, { access: "read-write" }),
      ...retentionEnv(props.retention),
      ...emailRouting,
      ...archiveEnv(props.archive, dev),
      /** The reports the domains' records ask for, read at their addresses (worker/reports). */
      DELIVERY_REPORTS: [
        ...(props.mtaSts === false ? [] : ["tls"]),
        ...(props.dmarc === false ? [] : ["dmarc"]),
      ].join(","),
      MAIL_STORAGE: bucket,
      /** Signs the remote image proxy's tokens (mail/remote-token.ts). */
      MAIL_REMOTE_KEY: remoteKey.text,
      EMAIL: Cloudflare.Email.SendEmail("EMAIL"),
      MAILBOX: Cloudflare.DurableObject("MAILBOX", {
        className: emailClasses.MAILBOX,
      }),
      // Gotenberg straight from Docker Hub, pinned by digest. Cloudflare
      // pulls it itself, so a deploy needs no local Docker. Only local
      // Office uploads are converted: documents can't reach the network.
      OFFICE_PREVIEW_CONTAINER: Cloudflare.Container("OfficePreview", {
        className: emailClasses.OFFICE_PREVIEW_CONTAINER,
        image: officePreviewImage,
        registryId: "docker.io",
        env: {
          CHROMIUM_DISABLE_ROUTES: "true",
          API_DISABLE_DOWNLOAD_FROM: "true",
          WEBHOOK_DISABLE: "true",
          LIBREOFFICE_DENY_LIST: ".*",
          API_TIMEOUT: "90s",
        },
        maxInstances: 2,
      }),
      OFFICE_PREVIEWS: resources.officePreviews,
      PUSH_NOTIFICATIONS: resources.pushNotifications,
    };
  });

/**
 * The bindings `Email()` adds, as the Worker sees them: the module's part of
 * `Env` (worker/bindings.d.ts).
 */
export type EmailEnv = Cloudflare.InferEnv<
  Effect.Success<ReturnType<typeof emailEnv>>
> &
  Partial<Record<(typeof emailSecrets)[number], string>>;

/**
 * The mail module's Cloudflare resources: the mail bucket, a SQLite Durable
 * Object per mailbox, the Office preview container, its queues, and the
 * outbound mail binding. For each of the workspace's `domains` (each a zone
 * in the account) it turns on Email Routing, which adds and locks the zone's
 * MX and SPF records, sends every address to the Worker, onboards the domain
 * to Email Sending, and queues its delivery events.
 */
export function Email(props: EmailInfraProps = {}) {
  const mtaSts = props.mtaSts ?? {};
  const dmarc = props.dmarc ?? {};
  const resources = emailResources();

  const {
    officePreviews,
    pushNotifications,
    deliveryEvents: deliveryEventsQueue,
  } = resources;

  return {
    name: EMAIL_MODULE,
    // index.ts default-exports `email()`, and exports the classes MAILBOX and OFFICE_PREVIEW_CONTAINER name.
    server: {
      entry: join(packageDir, "index.ts"),
      classes: Object.values(emailClasses),
    },
    routes: [JMAP_PATH],
    // Mail apps find JMAP from an address (RFC 8620 §2.2), and senders the
    // MTA-STS policy at mta-sts.<domain>.
    onDomains: (config) => ({
      paths: ["/.well-known/jmap"],
      hostnames: mtaSts
        ? config.domains.map((domain) => `mta-sts.${domain}`)
        : [],
    }),
    migrations: join(packageDir, "migrations"),
    client: {
      entry: join(packageDir, "src", "client.tsx"),
      assets: pdfjsAssets(),
    },
    secrets: [...emailSecrets],
    aiFeatures: {
      classification: "Spam checks and filing incoming mail into folders",
      translation: "Translating messages and attachments on request",
    },
    env: ({ origin }) => emailEnv(props, resources, origin),
    consumers: [
      // Each preview converts in a container; two at a time.
      {
        id: "OfficePreviewsConsumer",
        role: emailQueueRoles.officePreviews,
        queue: officePreviews,
        settings: {
          batchSize: 1,
          maxConcurrency: 2,
          maxRetries: 5,
          maxWaitTimeMs: 1000,
        },
      },
      {
        id: "PushNotificationsConsumer",
        role: emailQueueRoles.pushNotifications,
        queue: pushNotifications,
        settings: { batchSize: 10, maxRetries: 5, maxWaitTimeMs: 2000 },
      },
      {
        id: "DeliveryEventsConsumer",
        role: emailQueueRoles.deliveryEvents,
        queue: deliveryEventsQueue,
        settings: { batchSize: 10, maxRetries: 5, maxWaitTimeMs: 5000 },
      },
    ],
    afterWorker: ({ workerName, config }) =>
      Effect.gen(function* () {
        // Email Routing, Email Sending and event subscriptions have no local
        // emulation, so under `alchemy dev` (the dev, stack-test and e2e
        // stacks) they would act on the real zones. Locally, sent mail goes
        // to the EMAIL binding's local runtime instead.
        const alchemy = yield* Effect.serviceOption(AlchemyContext);

        if (Option.isSome(alchemy) && alchemy.value.dev) return;
        const { queueId: deliveryQueueId } = yield* deliveryEventsQueue;

        for (const domain of config.domains) {
          const id = domain.replaceAll(".", "-");

          const routing = yield* Cloudflare.Email.Routing(`Routing-${id}`, {
            zone: domain,
          });

          yield* Cloudflare.Email.CatchAll(`CatchAll-${id}`, {
            zone: routing.zoneId,
            actions: [{ type: "worker", value: [workerName] }],
          });
          yield* Cloudflare.Email.SendingSubdomain(`Sending-${id}`, {
            zoneId: routing.zoneId,
            name: domain,
          });
          yield* Cloudflare.Queues.Subscription(`DeliveryEvents-${id}`, {
            source: { type: "email.sending", zoneId: routing.zoneId, domain },
            events: deliveryEvents,
            queueId: deliveryQueueId,
          });

          if (mtaSts) {
            // Cloudflare's policy id, which it changes with the policy. A
            // domain set up by Cloudflare's guide has this CNAME already, so
            // it is adopted and, as it may be theirs, kept when MTA-STS goes.
            yield* Cloudflare.DNS.Record(`MtaSts-${id}`, {
              zoneId: routing.zoneId,
              name: `_mta-sts.${domain}`,
              type: "CNAME",
              content: EMAIL_ROUTING_MTA_STS,
              proxied: false,
            }).pipe(adopt(true), RemovalPolicy.retain(true));

            yield* TagRecord(`TlsReports-${id}`, {
              zoneId: routing.zoneId,
              name: `_smtp._tls.${domain}`,
              version: "TLSRPTv1",
              append: {
                rua: reportUris("tls-reports", domain, mtaSts.reports),
              },
            });
          }

          if (dmarc) {
            yield* TagRecord(`Dmarc-${id}`, {
              zoneId: routing.zoneId,
              name: `_dmarc.${domain}`,
              version: "DMARC1",
              // A subdomain without a record has its parent's policy.
              create: Boolean(dmarc.policy) || getDomain(domain) === domain,
              ...(dmarc.policy
                ? { set: { p: dmarc.policy } }
                : { defaults: { p: "none" } }),
              append: {
                rua: reportUris("dmarc-reports", domain, dmarc.reports),
              },
            });
          }
        }
      }),
  } satisfies WorkspaceModuleInfra;
}
