import { inJsonList } from "@open-workspace/core/module";
import { and, desc, eq, sql as query, inArray, isNotNull } from "drizzle-orm";

import { blockPatternsFor } from "../../shared/mail-feedback";
import type {
  FeedbackLabel,
  SenderBlock,
  SenderStatus,
} from "../../shared/mail-feedback";
import type { SenderHistory } from "../mail/message-security";
import { senderFeedback, senders } from "./schema";
import type { NewEmail } from "./schema";
import type { MailboxDatabase } from "./support";

function normalized(address: string | null | undefined) {
  const value = address?.trim().toLocaleLowerCase() ?? "";
  const at = value.lastIndexOf("@");

  return at > 0 && at < value.length - 1
    ? { address: value, domain: value.slice(at + 1) }
    : null;
}

function timestamp(value: NewEmail["timelineAt"]) {
  return value instanceof Date ? value.getTime() : Number(value);
}

/** What writes the sender tables: the Mailbox's database or its transaction. */
type SenderWriter = Pick<MailboxDatabase, "insert" | "update">;

/**
 * Upserts the correspondent counters for one stored message. Call it inside
 * the transaction that inserted the row so counts never drift from `emails`.
 */
export function recordCorrespondents(
  db: Pick<MailboxDatabase, "insert">,
  email: NewEmail
) {
  const at = new Date(timestamp(email.timelineAt));

  if (email.direction === "incoming") {
    const sender = normalized(email.fromJson[0]?.address);

    if (!sender) return;
    db.insert(senders)
      .values({
        ...sender,
        firstSeenAt: at,
        lastSeenAt: at,
        messageCount: 1,
      })
      .onConflictDoUpdate({
        target: senders.address,
        set: {
          firstSeenAt: query`min(coalesce(${senders.firstSeenAt}, ${at.getTime()}), ${at.getTime()})`,
          lastSeenAt: query`max(coalesce(${senders.lastSeenAt}, ${at.getTime()}), ${at.getTime()})`,
          messageCount: query`${senders.messageCount} + 1`,
        },
      })
      .run();

    return;
  }

  const recipients = new Map<string, string>();

  for (const recipient of [
    ...(email.toJson ?? []),
    ...(email.ccJson ?? []),
    ...(email.bccJson ?? []),
  ]) {
    const value = normalized(recipient.address);

    if (value) recipients.set(value.address, value.domain);
  }

  for (const [address, domain] of recipients) {
    db.insert(senders)
      .values({ address, domain, outboundCount: 1, lastOutboundAt: at })
      .onConflictDoUpdate({
        target: senders.address,
        set: {
          outboundCount: query`${senders.outboundCount} + 1`,
          lastOutboundAt: query`max(coalesce(${senders.lastOutboundAt}, ${at.getTime()}), ${at.getTime()})`,
        },
      })
      .run();
  }
}

export function senderHistory(db: MailboxDatabase, addresses: string[]) {
  const unique = [
    ...new Set(addresses.map((address) => address.toLocaleLowerCase())),
  ];

  const rows = db
    .select({
      address: senders.address,
      inboundCount: senders.messageCount,
      outboundCount: senders.outboundCount,
    })
    .from(senders)
    .where(inJsonList(senders.address, unique))
    .all();

  return new Map<string, SenderHistory>(
    rows.map(({ address, ...history }) => [address, history])
  );
}

/** The most specific mailbox block covering an address, if any. */
export function mailboxBlockFor(db: MailboxDatabase, address: string) {
  const patterns = blockPatternsFor(address);

  if (!patterns.length) return null;

  const rows = db
    .select({ address: senders.address, at: senders.blockedAt })
    .from(senders)
    .where(
      and(isNotNull(senders.blockedAt), inArray(senders.address, patterns))
    )
    .all();

  return firstBlock(
    address,
    new Map(rows.map((row) => [row.address, Number(row.at)])),
    false
  );
}

export function blockFromPattern(
  pattern: string,
  at: number,
  workspace: boolean
) {
  return {
    pattern,
    scope: pattern.startsWith("@") ? "domain" : "address",
    workspace,
    at,
  } satisfies SenderBlock;
}

/** An exact address wins over its parent domains. */
function firstBlock(
  address: string,
  patterns: ReadonlyMap<string, number>,
  workspace: boolean
) {
  for (const pattern of blockPatternsFor(address)) {
    const blockedAt = patterns.get(pattern);

    if (blockedAt !== undefined) {
      return blockFromPattern(pattern, blockedAt, workspace);
    }
  }

  return null;
}

/** The addresses a message comes from: its From and its envelope sender. */
export type MessageSenders = {
  from: string | null | undefined;
  envelopeFrom: string | null | undefined;
};

/**
 * The block holding a message back: the workspace's (`workspaceBlocks`)
 * on its From or its envelope sender, else the mailbox's (`mailboxBlock`
 * looks one address up); null when none. The one rule, for delivery, the
 * reader, a block that moves existing mail, and what Not spam or a reply
 * says about a sender.
 */
export function senderBlockFor(
  sender: MessageSenders,
  workspaceBlocks: ReadonlyMap<string, number>,
  mailboxBlock: (address: string) => SenderBlock | null
) {
  const addresses = [sender.from, sender.envelopeFrom].flatMap((address) => {
    const value = address?.trim().toLocaleLowerCase() ?? "";

    return value.includes("@") ? [value] : [];
  });

  for (const address of addresses) {
    const block = firstBlock(address, workspaceBlocks, true);

    if (block) return block;
  }

  for (const address of addresses) {
    const block = mailboxBlock(address);

    if (block) return block;
  }

  return null;
}

/** Block, trust and report state of each address in this mailbox (lowercased keys). */

export function senderStatuses(db: MailboxDatabase, addresses: string[]) {
  const unique = [
    ...new Set(addresses.map((address) => address.toLocaleLowerCase())),
  ];

  // Domain blocks apply to multiple senders; fetch those rows in the same read.
  const keys = [...unique, ...unique.flatMap(blockPatternsFor)];

  const rows = db
    .select({
      address: senders.address,
      blockedAt: senders.blockedAt,
      trustedAt: senders.trustedAt,
      reportedAt: senders.reportedAt,
    })
    .from(senders)
    .where(inJsonList(senders.address, keys))
    .all();

  const byAddress = new Map(rows.map((row) => [row.address, row]));

  const blocks = new Map(
    rows.flatMap((row) =>
      row.blockedAt ? [[row.address, row.blockedAt.getTime()] as const] : []
    )
  );

  const result = new Map<string, SenderStatus>();

  for (const address of unique) {
    const row = byAddress.get(address);
    result.set(address, {
      block: firstBlock(address, blocks, false),
      trustedAt: row?.trustedAt?.getTime() ?? null,
      reportedAt: row?.reportedAt?.getTime() ?? null,
    });
  }

  return result;
}

function patternDomain(pattern: string) {
  return pattern.startsWith("@")
    ? pattern.slice(1)
    : pattern.slice(pattern.lastIndexOf("@") + 1);
}

/** Blocking clears trust: the two decisions are mutually exclusive. */
export function setSenderBlocked(
  db: SenderWriter,
  pattern: string,
  now: number
) {
  const blockedAt = new Date(now);

  db.insert(senders)
    .values({ address: pattern, domain: patternDomain(pattern), blockedAt })
    .onConflictDoUpdate({
      target: senders.address,
      set: { blockedAt, trustedAt: null },
    })
    .run();
}

/** Trusting an address also lifts a block on that exact address. */
export function setSenderTrusted(
  db: SenderWriter,
  address: string,
  trusted: boolean,
  now: number
) {
  const value = address.toLocaleLowerCase();

  if (!trusted) {
    db.update(senders)
      .set({ trustedAt: null })
      .where(eq(senders.address, value))
      .run();

    return;
  }

  const trustedAt = new Date(now);

  db.insert(senders)
    .values({ address: value, domain: patternDomain(value), trustedAt })
    .onConflictDoUpdate({
      target: senders.address,
      set: { trustedAt, blockedAt: null },
    })
    .run();
}

export type BlockedSenderItem = {
  pattern: string;
  scope: "address" | "domain";
  blockedAt: number;
  messageCount: number;
};

export function listBlockedSenders(db: MailboxDatabase) {
  return db
    .select({
      address: senders.address,
      blockedAt: senders.blockedAt,
      messageCount: senders.messageCount,
    })
    .from(senders)
    .where(isNotNull(senders.blockedAt))
    .orderBy(desc(senders.blockedAt))
    .limit(500)
    .all()
    .map(
      (row) =>
        ({
          pattern: row.address,
          scope: row.address.startsWith("@") ? "domain" : "address",
          blockedAt: Number(row.blockedAt),
          messageCount: row.messageCount,
        }) satisfies BlockedSenderItem
    );
}

export function recordSenderFeedback(
  db: SenderWriter,
  input: {
    id: string;
    address: string;
    emailId: string | null;
    label: FeedbackLabel;
    userId: string | null;
    now: number;
  }
) {
  const address = input.address.toLocaleLowerCase();
  const domain = patternDomain(address);
  const at = new Date(input.now);

  db.insert(senderFeedback)
    .values({
      id: input.id,
      address,
      domain,
      emailId: input.emailId,
      label: input.label,
      userId: input.userId,
      createdAt: at,
    })
    .run();

  if (input.label === "not_spam") return;
  db.insert(senders)
    .values({ address, domain, reportedAt: at })
    .onConflictDoUpdate({
      target: senders.address,
      set: { reportedAt: at, trustedAt: null },
    })
    .run();
}

/**
 * Report history for the classifier: what people in this mailbox said about
 * the sender before. Every label other than "not_spam" counts as a report.
 */
export function senderFeedbackSummary(db: MailboxDatabase, address: string) {
  const value = address.toLocaleLowerCase();
  const { label, address: sender } = senderFeedback;

  const [counts] = db
    .select({
      spamReports: query<number>`count(*) filter (where ${label} <> 'not_spam' and ${sender} = ${value})`,
      notSpam: query<number>`count(*) filter (where ${label} = 'not_spam' and ${sender} = ${value})`,
      domainReports: query<number>`count(*) filter (where ${label} <> 'not_spam')`,
    })
    .from(senderFeedback)
    .where(eq(senderFeedback.domain, patternDomain(value)))
    .all();

  return counts;
}

export type SenderFeedbackSummary = ReturnType<typeof senderFeedbackSummary>;
