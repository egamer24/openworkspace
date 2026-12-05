import { normalizeAddress } from "@open-workspace/core/module";

import { mailboxStub } from "../mailbox";
import {
  addressExists,
  MAX_REPORT_MESSAGE_BYTES,
  receiveReport,
  reportKind,
} from "../reports/intake";
import { receiveArchived } from "./archive";
import { inboundDeliveryId, inboundMessageDigest } from "./inbound-delivery";
import { listRecipients } from "./mailing-list";
import { forwardInbound, resolveInboundRoute } from "./routing";
import { rawMessageKey } from "./storage-keys";

type ReceivedMessage = { from: string; to: string };

/**
 * Stores a received message in each of `targets`' mailboxes, each with its
 * own original (deleting one copy for good leaves the others theirs), and
 * archives it once as `archiveAs`'s from the first copy. Members of a list
 * get `listAddress`, the list's own address. A target that fails is logged
 * and the others still get it; only when every one fails does this throw,
 * and the sender gets a bounce.
 */
async function deliverInto(input: {
  env: Env;
  message: ReceivedMessage;
  raw: ArrayBuffer;
  receivedAt: number;
  targets: readonly string[];
  archiveAs: string;
  listAddress?: string;
}) {
  const { env, message, raw, receivedAt } = input;
  const rawDigest = await inboundMessageDigest(raw);

  const deliveryOf = async (mailboxId: string) => {
    const id = await inboundDeliveryId({
      mailboxId,
      envelopeFrom: message.from,
      envelopeTo: message.to,
      rawDigest,
    });

    return { id, mailboxId, rawObjectKey: rawMessageKey(mailboxId, id) };
  };

  const deliveries = await Promise.all(input.targets.map(deliveryOf));

  const archived =
    deliveries.find(({ mailboxId }) => mailboxId === input.archiveAs) ??
    (await deliveryOf(input.archiveAs));

  await receiveArchived(
    env,
    {
      id: archived.id,
      mailboxId: input.archiveAs,
      sourceKey: deliveries[0]?.rawObjectKey ?? null,
      receivedAt,
    },
    raw,
    async () => {
      const results = await Promise.allSettled(
        deliveries.map(async (delivery) => {
          // Stored before it is queued: a failed upload fails this copy
          // instead of leaving a delivery without its original.
          await env.MAIL_STORAGE.put(delivery.rawObjectKey, raw, {
            httpMetadata: { contentType: "message/rfc822" },
          });
          await mailboxStub(env, delivery.mailboxId).enqueueInbound({
            ...delivery,
            envelopeFrom: message.from,
            envelopeTo: message.to,
            listAddress: input.listAddress,
            receivedAt,
          });
        })
      );

      for (const [index, delivery] of deliveries.entries()) {
        const result = results[index];

        if (result?.status === "rejected") {
          console.error(
            `Could not deliver mail for ${message.to} into ${delivery.mailboxId}`,
            result.reason
          );
        }
      }

      if (results.every((result) => result.status === "rejected")) {
        throw new Error(`Delivering mail for ${message.to} failed`);
      }
    }
  );
}

/**
 * Stores incoming mail for a workspace address, fans a list's mail out, or
 * forwards it. An alias, a plus address or the catch-all delivers into its
 * mailbox with the envelope recipient kept as the address it was sent to.
 */
export async function receiveEmail(message: ForwardableEmailMessage, env: Env) {
  const receivedAt = Date.now();
  const recipient = normalizeAddress(message.to);
  // A report on the workspace's domains (worker/reports), unless someone
  // made an address of that very name; a catch-all doesn't take it.
  const report = reportKind(env, recipient);

  if (report && !(await addressExists(env.DB, recipient))) {
    // Not read at all past what a report could be.
    if (message.rawSize > MAX_REPORT_MESSAGE_BYTES) {
      console.warn(
        `A ${message.rawSize}-byte message to ${recipient} from ${message.from} is too big to be a report`
      );

      return;
    }

    await receiveReport(
      env,
      report,
      await new Response(message.raw).arrayBuffer()
    );

    return;
  }

  const route = await resolveInboundRoute(env.DB, recipient);

  if (!route) {
    message.setReject(`Mailbox ${recipient} does not exist`);

    return;
  }

  const raw = await new Response(message.raw).arrayBuffer();

  if (route.kind === "forward") {
    // Archived as the forward address's only once forwarded: nothing else
    // keeps a copy, and archiving never throws.
    await forwardInbound({
      env,
      message,
      raw,
      forwardTo: route.forwardTo,
      archive: async () =>
        receiveArchived(
          env,
          {
            id: await inboundDeliveryId({
              mailboxId: route.id,
              envelopeFrom: message.from,
              envelopeTo: message.to,
              rawDigest: await inboundMessageDigest(raw),
            }),
            mailboxId: route.id,
            sourceKey: null,
            receivedAt,
          },
          raw
        ),
    });

    return;
  }

  const { mailbox } = route;

  if (mailbox.delivery === "list" && mailbox.teamId) {
    const recipients = await listRecipients({
      env,
      list: {
        id: mailbox.id,
        address: `${mailbox.localPart}@${mailbox.domain}`,
        teamId: mailbox.teamId,
        listPosting: mailbox.listPosting,
      },
      message,
      raw,
    });

    if (recipients) {
      await deliverInto({
        env,
        message,
        raw,
        receivedAt,
        ...recipients,
        archiveAs: mailbox.id,
      });
    }

    return;
  }

  await deliverInto({
    env,
    message,
    raw,
    receivedAt,
    targets: [mailbox.id],
    archiveAs: mailbox.id,
  });
}
