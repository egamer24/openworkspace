import {
  backupObject,
  holdsScope,
  resolveBackedUpPeople,
  createDb,
  mailboxAddressPredicate,
  mailboxAddressSql,
  normalizeMailboxAddress,
} from "@open-workspace/core/module";
import type {
  AppEnv,
  BackupRestoreItem,
  BackupRestoreObject,
  BackupRestoreResult,
  BackupSnapshot,
  Database,
} from "@open-workspace/core/module";
import { mailboxes } from "@open-workspace/core/schema";
import { and, eq, isNotNull } from "drizzle-orm";
import type { Context } from "hono";
import { z } from "zod";

import { autoReplyAudiences, replyActionModes } from "../../shared/mail";
import { normalizeBlockPattern } from "../../shared/mail-feedback";
import {
  BLOCK_SENDERS_SCOPE,
  IMPORT_MAIL_SCOPE,
  MAIL_ORGANIZE_SCOPE,
  MAIL_SEND_SCOPE,
} from "../../shared/permissions";
import {
  blockedSenders,
  mailboxNotificationPreferences,
  signatures,
} from "../db/schema";
import { autoReplyImagePrefix } from "../mail/auto-reply";
import { importedEmailId } from "../mail/import";
import { ruleActionSchema, ruleConditionSchema } from "../mail/rules";
import { storedImageRefSchema } from "../mail/schemas";
import { signatureImagePrefix } from "../mail/signatures";
import { draftFileKey } from "../mail/uploads";
import {
  blocksOwnMailDomain,
  forgetWorkspaceBlockPatterns,
  mailboxBlockRefused,
} from "../mail/workspace-safety";
import { mailboxStub } from "../mailbox";
import type { BackupDraftKey } from "../mailbox/mailbox-backup";
import {
  PART_BYTES,
  backupFile,
  backupFileParts,
  restoreFileParts,
} from "./file-parts";

/**
 * What a snapshot keeps beside the mail (mail-backup.ts). In each address's
 * folder: a `settings` line (folders, rules, auto-reply, AI instructions,
 * sender blocks, the address's signature, notification choices), a `draft`
 * line a draft, and a `file` line for each image or file they keep in R2.
 * In `workspace`: the workspace's blocked senders and people's signatures,
 * and their images. Each line names a stored object, so what didn't change
 * costs no storage. People are named by id and primary address.
 */

export const WORKSPACE_FOLDER = "workspace";

const JSON_OBJECT = { extension: "json", contentType: "application/json" };

const FILE_OBJECT = {
  extension: "bin",
  contentType: "application/octet-stream",
};

type UserRef = { id: string; address: string | null };

/** A line as written; `restorePiece` reads it back with `pieceLine`. */
type PieceLine = z.infer<typeof pieceLine> & { object?: string };

/** A line to write and its object's bytes; null when the object is gone. */
type Piece = {
  line: PieceLine;
  type: { extension: string; contentType: string };
  bytes: () => Promise<Uint8Array<ArrayBuffer> | null>;
  largeFile?: { env: Env; key: string; size: number };
};

function jsonPiece(line: PieceLine, json: string) {
  return {
    line,
    type: JSON_OBJECT,
    bytes: () => Promise.resolve(new TextEncoder().encode(json)),
  } satisfies Piece;
}

function filePiece(env: Env, line: PieceLine, key: string, size = 0) {
  return {
    line,
    type: FILE_OBJECT,
    largeFile: size > PART_BYTES ? { env, key, size } : undefined,
    async bytes() {
      const object = await env.MAIL_STORAGE.get(key);

      return object ? new Uint8Array(await object.arrayBuffer()) : null;
    },
  } satisfies Piece;
}

/** Each person's id with their primary address, which finds them again after a restore. */
export async function userRefs(db: Database) {
  const rows = await db
    .select({ id: mailboxes.ownerUserId, address: mailboxAddressSql })
    .from(mailboxes)
    .where(eq(mailboxes.isPrimary, true));

  const addresses = new Map(rows.map((row) => [row.id, row.address]));

  return (id: string) =>
    ({ id, address: addresses.get(id) ?? null }) satisfies UserRef;
}

/** What a mailbox keeps beside its mail, as pieces of the snapshot. */
export async function mailboxPieces(
  env: Env,
  mailboxId: string,
  /** People by id, read once a batch rather than once an address. */
  refs: ReturnType<typeof userRefs>
) {
  const db = createDb(env.DB);

  const [settings, [signature], notifications, ref] = await Promise.all([
    mailboxStub(env, mailboxId).backupSettings(),
    db
      .select({
        html: signatures.html,
        text: signatures.text,
        images: signatures.images,
        useOnNew: signatures.useOnNew,
        useOnReply: signatures.useOnReply,
      })
      .from(signatures)
      .where(eq(signatures.mailboxId, mailboxId))
      .limit(1),
    db
      .select({
        userId: mailboxNotificationPreferences.userId,
        enabled: mailboxNotificationPreferences.enabled,
      })
      .from(mailboxNotificationPreferences)
      .where(eq(mailboxNotificationPreferences.mailboxId, mailboxId)),
    refs,
  ]);

  const kept = {
    ...settings,
    signature: signature ?? null,
    notifications: notifications.map((row) => ({
      user: ref(row.userId),
      enabled: row.enabled,
    })),
  };

  const pieces: Piece[] = [];

  // A mailbox with nothing set adds no line.
  if (
    Object.values(kept).some((value) =>
      Array.isArray(value) ? value.length > 0 : value !== null
    )
  ) {
    pieces.push(jsonPiece({ kind: "settings" }, JSON.stringify(kept)));
  }

  const autoReplyImages = new Map(
    [
      ...(settings.autoReply?.inside.images ?? []),
      ...(settings.autoReply?.outside.images ?? []),
    ].map((image) => [image.contentId, image])
  );

  for (const image of autoReplyImages.values()) {
    pieces.push(
      filePiece(
        env,
        {
          kind: "file",
          target: "auto-reply",
          name: image.contentId,
          contentType: image.contentType,
        },
        `${autoReplyImagePrefix(mailboxId)}${image.contentId}`
      )
    );
  }

  for (const image of signature?.images ?? []) {
    pieces.push(
      filePiece(
        env,
        {
          kind: "file",
          target: "signature",
          name: image.contentId,
          contentType: image.contentType,
        },
        `${signatureImagePrefix(mailboxId)}${image.contentId}`
      )
    );
  }

  return pieces;
}

/** Each draft and its files go in the same batch, in restore order. */
export async function writeMailboxDrafts(
  env: Env,
  snapshot: BackupSnapshot,
  mailbox: { id: string; address: string },
  refs: ReturnType<typeof userRefs>,
  after: BackupDraftKey | null,
  budget: number,
  fullBudget: number
) {
  const stub = mailboxStub(env, mailbox.id);
  const ref = await refs;
  let stored = 0;
  let last = after;

  while (stored < budget) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each page starts after the last written draft
    const page = await stub.listBackupDrafts(last);

    if (!page.length) return { stored, more: false, last };

    for (const draft of page) {
      const user = ref(draft.userId);

      const pieces: Piece[] = [
        jsonPiece({ kind: "draft", user }, JSON.stringify(draft)),
      ];

      for (const file of draft.attachments) {
        pieces.push(
          filePiece(
            env,
            {
              kind: "file",
              target: "draft",
              user,
              name: file.uploadId,
              filename: file.filename,
              contentType: file.contentType,
            },
            file.r2Key,
            file.size
          )
        );
      }

      const cost = pieces.reduce((sum, piece) => sum + pieceCost(piece), 0);

      if (cost > budget - stored && budget - stored < fullBudget) {
        return { stored, more: true, last };
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- write this draft and its files before advancing the cursor
      await writePieces(snapshot, mailbox.address, pieces, 0, cost);
      stored += cost;
      last = { userId: draft.userId, id: draft.id };
    }
  }

  return { stored, more: true, last };
}

/** The workspace's blocked senders and people's signatures, as pieces. */
export async function workspacePieces(env: Env) {
  const db = createDb(env.DB);

  const [blocked, personal, ref] = await Promise.all([
    db
      .select({
        pattern: blockedSenders.pattern,
        createdAt: blockedSenders.createdAt,
      })
      .from(blockedSenders),
    db
      .select({
        userId: signatures.userId,
        html: signatures.html,
        text: signatures.text,
        images: signatures.images,
        useOnNew: signatures.useOnNew,
        useOnReply: signatures.useOnReply,
      })
      .from(signatures)
      .where(isNotNull(signatures.userId)),
    userRefs(db),
  ]);

  const owned = personal.flatMap(({ userId, ...signature }) =>
    userId ? [{ ...signature, user: ref(userId) }] : []
  );

  if (!blocked.length && !owned.length) return [];

  return [
    jsonPiece(
      { kind: "workspace" },
      JSON.stringify({ blockedSenders: blocked, signatures: owned })
    ),
    ...owned.flatMap((signature) =>
      signature.images.map((image) =>
        filePiece(
          env,
          {
            kind: "file",
            target: "signature",
            user: signature.user,
            name: image.contentId,
            contentType: image.contentType,
          },
          `${signatureImagePrefix(signature.user.id)}${image.contentId}`
        )
      )
    ),
  ];
}

function pieceCost(piece: Piece) {
  return piece.largeFile ? Math.ceil(piece.largeFile.size / PART_BYTES) : 1;
}

/**
 * Stores and writes up to `limit` pieces from `skip` on (each about 3
 * subrequests, as a new message), and resolves to how many it took and
 * where the next batch starts, or null after the last.
 */
export async function writePieces(
  snapshot: BackupSnapshot,
  folder: string,
  pieces: Piece[],
  skip: number,
  limit: number
) {
  const lines: PieceLine[] = [];

  let stored = 0;
  let next = skip;

  for (const piece of pieces.slice(skip)) {
    const cost = pieceCost(piece);

    if (limit <= 0 || (stored > 0 && stored + cost > limit)) break;
    next++;
    stored += cost;
    const label = `${folder} ${piece.line.kind} ${"name" in piece.line ? piece.line.name : ""}`;

    try {
      if (piece.largeFile && piece.line.kind === "file") {
        // oxlint-disable-next-line eslint/no-await-in-loop -- bound concurrent reads for this batch
        const file = await backupFileParts(
          piece.largeFile.env.MAIL_STORAGE,
          piece.largeFile.key,
          snapshot
        );

        lines.push({ ...piece.line, file });
        continue;
      }

      // oxlint-disable-next-line eslint/no-await-in-loop -- one file in memory at a time
      const bytes = await piece.bytes();

      if (!bytes) {
        snapshot.error(`${label}: missing, left out`);
        continue;
      }

      lines.push({
        ...piece.line,
        // oxlint-disable-next-line eslint/no-await-in-loop -- see above
        object: await snapshot.putObject(await backupObject(bytes), piece.type),
      });
    } catch (cause) {
      snapshot.error(
        `${label}: ${cause instanceof Error ? cause.message : String(cause)}`
      );
    }
  }

  if (lines.length) snapshot.writeLines(folder, lines);

  return {
    stored,
    next: next < pieces.length ? next : null,
  };
}

/** The address a folder of the snapshot is for, if it is here and keeps mail. */
export async function mailboxAt(env: Env, folder: string) {
  const address = normalizeMailboxAddress(folder);

  const [mailbox] = await createDb(env.DB)
    .select({ id: mailboxes.id, address: mailboxAddressSql })
    .from(mailboxes)
    .where(
      and(mailboxAddressPredicate(address), eq(mailboxes.delivery, "inbox"))
    )
    .limit(1);

  return mailbox ?? null;
}

const id = z.string().min(1).max(200);

/** A content or upload id, the last part of an R2 key. */
const keyName = id.regex(/^[^/\\]+$/u).refine((name) => !/^\.\.?$/u.test(name));

export const userRef = z.object({
  id,
  address: z.string().max(320).nullable(),
});

const date = z.coerce.date();

const richImage = z.object({
  contentId: keyName,
  filename: z.string().max(255),
  contentType: z.string().max(255),
  size: z.number().int().nonnegative(),
});

const richMessage = z.object({
  enabled: z.boolean(),
  subject: z.string().max(998).nullable(),
  html: z.string(),
  text: z.string(),
  images: z.array(richImage),
});

const signature = z.object({
  html: z.string(),
  text: z.string(),
  images: z.array(richImage),
  useOnNew: z.boolean(),
  useOnReply: z.boolean(),
});

const settingsObject = z.object({
  folders: z.array(
    z.object({ id, name: z.string().max(80), sortOrder: z.number().int() })
  ),
  systemFolderOrder: z.array(
    z.object({ folderId: id, sortOrder: z.number().int() })
  ),
  rules: z.array(
    z.object({
      id,
      position: z.number().int(),
      name: z.string().max(200),
      enabled: z.boolean(),
      match: z.enum(["all", "any"]),
      conditionsJson: z.array(ruleConditionSchema),
      actionsJson: z.array(ruleActionSchema),
      stopProcessing: z.boolean(),
      updatedAt: date,
    })
  ),
  autoReply: z
    .object({
      id: z.number().int(),
      enabled: z.boolean(),
      startsAt: date.nullable(),
      endsAt: date.nullable(),
      replyIntervalDays: z.number().int().positive(),
      inside: richMessage,
      outside: richMessage.extend({ audience: z.enum(autoReplyAudiences) }),
      updatedBy: id,
      updatedAt: date,
    })
    .nullable(),
  autoReplyLog: z.array(
    z.object({
      senderAddress: z.string().max(320),
      lastRepliedAt: date,
      lastOriginalEmailId: id,
      lastOutboundMessageId: z.string().max(998).nullable(),
    })
  ),
  ai: z
    .object({
      id,
      instructions: z.string().max(4000),
      confidenceThreshold: z.number().int().min(50).max(100),
      updatedAt: date,
    })
    .nullable(),
  senders: z.array(
    z.object({
      address: z.string().max(320),
      domain: z.string().max(320),
      blockedAt: date.nullable(),
      trustedAt: date.nullable(),
    })
  ),
  signature: signature.nullable(),
  notifications: z.array(z.object({ user: userRef, enabled: z.boolean() })),
});

const draftObject = z.object({
  id,
  kind: z.enum(["compose", "reply", "forward"]),
  sourceEmailId: id.nullable(),
  forwardedFiles: z.array(z.string()).nullable().default(null),
  /** The Message-ID of the message replied to or forwarded (snapshots from 0.4.0 lack it). */
  sourceMessageId: z.string().max(998).nullable().default(null),
  conversationId: id.nullable(),
  replyMode: z.enum(replyActionModes).nullable(),
  to: z.array(z.string().max(998)),
  cc: z.array(z.string().max(998)),
  bcc: z.array(z.string().max(998)),
  replyTo: z.string().max(998).nullable(),
  subject: z.string(),
  bodyText: z.string(),
  bodyHtml: z.string().nullable(),
  editorHtml: z.string().nullable(),
  // The editor HTML refers to the copied signature image by its original owner and CID.
  attachments: z.array(
    z.object({
      assetId: id,
      storedImage: storedImageRefSchema.optional(),
      uploadId: keyName,
      disposition: z.enum(["attachment", "inline"]),
      contentId: z.string().max(998).nullable(),
      filename: z.string().max(255),
      contentType: z.string().max(255),
      size: z.number().int().nonnegative(),
    })
  ),
});

const workspaceObject = z.object({
  blockedSenders: z.array(
    z.object({ pattern: z.string().max(320), createdAt: date })
  ),
  signatures: z.array(signature.extend({ user: userRef })),
});

const pieceLine = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("settings") }),
  z.object({ kind: z.literal("draft"), user: userRef }),
  z.object({ kind: z.literal("workspace") }),
  z.object({
    kind: z.literal("file"),
    target: z.enum(["draft", "auto-reply", "signature"]),
    file: backupFile.optional(),
    user: userRef.optional(),
    name: keyName,
    filename: z.string().max(255).optional(),
    contentType: z.string().max(255),
  }),
]);

/**
 * The largest settings or draft object read: what the restore route took
 * whole before objects were streamed. A workspace's object holds every
 * signature and blocked sender, so it isn't small.
 */
const MAX_JSON_OBJECT_BYTES = 26 * 1024 * 1024;

/** A JSON object's content (a piece's settings, a draft), read whole. */
async function parseObject<T>(
  schema: z.ZodType<T>,
  object: BackupRestoreObject | null
) {
  if (!object || object.size > MAX_JSON_OBJECT_BYTES) return undefined;

  try {
    const text = await new Response(object.body).text();

    return schema.safeParse(JSON.parse(text)).data;
  } catch {
    // Bytes that aren't the ones named error the stream; core refuses the line.
    return undefined;
  }
}

/** Writing into any mailbox, as importing does, with what its own route asks. */
const anyMailbox = (scope: string) => [IMPORT_MAIL_SCOPE, scope];

/** A team address's signature: Administration → Teams. */
const TEAMS_SCOPE = "admin.teams";

/**
 * The scopes restoring a piece needs: those of the routes that write what
 * it holds, and `admin.import_mail` for anyone's mailbox, as only importing
 * may write there. Folders, rules, the auto-reply, AI instructions, sender
 * choices, people's signatures and notification choices: `mail.organize`;
 * drafts and their files: `mail.send`; a team address's signature:
 * `admin.teams`. The workspace's blocked senders (`admin.blocked_senders`)
 * and signatures, and an address's own signature, are in the object, so
 * `restorePiece` checks those (`lacking`). Null for a line that is no
 * piece (a message).
 */
export function pieceScopes({ line }: Pick<BackupRestoreItem, "line">) {
  const piece = pieceLine.safeParse(line).data;

  if (!piece) return null;

  switch (piece.kind) {
    case "draft": {
      return anyMailbox(MAIL_SEND_SCOPE);
    }

    case "file": {
      if (piece.target === "draft") return anyMailbox(MAIL_SEND_SCOPE);

      return piece.target === "signature" && !piece.user
        ? [TEAMS_SCOPE]
        : anyMailbox(MAIL_ORGANIZE_SCOPE);
    }

    case "settings": {
      return anyMailbox(MAIL_ORGANIZE_SCOPE);
    }

    case "workspace": {
      return [];
    }

    default: {
      const unexpected: never = piece;
      throw new Error(`Unknown backup piece ${JSON.stringify(unexpected)}`);
    }
  }
}

const restored = (changed: boolean) =>
  ({
    status: changed ? "restored" : "exists",
  }) satisfies BackupRestoreResult;

const skipped = (reason: string) =>
  ({
    status: "skipped",
    reason,
  }) satisfies BackupRestoreResult;

/** As core skips a line whose `restoreScopes` the sign-in lacks; null when it holds them. */
function lacking(c: Context<AppEnv>, scopes: string[]) {
  const missing = [...new Set(scopes)].filter((scope) => !holdsScope(c, scope));

  return missing.length
    ? skipped(`this sign-in lacks ${missing.join(", ")}`)
    : null;
}

/**
 * Puts a piece back; what exists is left as it is. Null for a line that
 * is no piece (a message).
 */
export async function restorePiece(
  c: Context<AppEnv>,
  { folder, line, object }: BackupRestoreItem
) {
  const piece = pieceLine.safeParse(line).data;

  if (!piece) return null;

  if (!object && !(piece.kind === "file" && piece.file)) {
    return skipped("missing");
  }

  const { env } = c;
  const db = createDb(env.DB);

  const mailbox =
    folder === WORKSPACE_FOLDER ? null : await mailboxAt(env, folder);

  if (folder !== WORKSPACE_FOLDER && !mailbox) {
    return skipped(`no mailbox ${folder}`);
  }

  const person = "user" in piece ? piece.user : undefined;

  const owner = person
    ? (await resolveBackedUpPeople(db, [person])).get(person)
    : null;

  if (person && !owner) {
    return skipped("no such person");
  }

  if (piece.kind === "workspace") {
    const data = await parseObject(workspaceObject, object);

    if (!data) return skipped("damaged");

    const refused = lacking(c, [
      ...(data.blockedSenders.length ? [BLOCK_SENDERS_SCOPE] : []),
      ...(data.signatures.length ? anyMailbox(MAIL_ORGANIZE_SCOPE) : []),
    ]);

    if (refused) return refused;
    const actor = c.get("user").id;

    const blocks = await Promise.all(
      data.blockedSenders.map((row) => {
        const pattern = normalizeBlockPattern(row.pattern);

        // As the admin screen: never the workspace's own mail domains.
        return pattern && !blocksOwnMailDomain(pattern)
          ? db
              .insert(blockedSenders)
              .values({
                pattern,
                createdByUserId: actor,
                createdAt: row.createdAt,
              })
              .onConflictDoNothing()
              .returning({ pattern: blockedSenders.pattern })
          : [];
      })
    );

    if (blocks.flat().length) forgetWorkspaceBlockPatterns();

    const people = await resolveBackedUpPeople(
      db,
      data.signatures.map(({ user }) => user)
    );

    const added = await Promise.all(
      data.signatures.map(({ user, ...row }) => {
        const userId = people.get(user);

        return userId
          ? db
              .insert(signatures)
              .values({ ...row, userId })
              .onConflictDoNothing()
              .returning({ userId: signatures.userId })
          : [];
      })
    );

    return restored([...blocks, ...added].flat().length > 0);
  }

  if (piece.kind === "file") {
    // Where the file lives under its new owner: the address, or the person.
    const prefixes = {
      signature: owner ?? mailbox?.id,
      "auto-reply": mailbox && autoReplyImagePrefix(mailbox.id),
      draft: mailbox && owner && draftFileKey(mailbox.id, owner, ""),
    };

    const prefix =
      piece.target === "signature"
        ? prefixes.signature && signatureImagePrefix(prefixes.signature)
        : prefixes[piece.target];

    if (!prefix) return skipped("no owner");
    const target = `${prefix}${piece.name}`;

    // Keep a dependent file retryable if its draft was skipped or failed.
    if (
      piece.target === "draft" &&
      mailbox &&
      owner &&
      !(await mailboxStub(env, mailbox.id).holdsDraftFile(owner, target))
    ) {
      return skipped("no draft holds this file");
    }

    if (await env.MAIL_STORAGE.head(target)) return restored(false);

    const options = {
      httpMetadata: { contentType: piece.contentType },
      customMetadata: piece.filename
        ? { filename: piece.filename, contentType: piece.contentType }
        : undefined,
    };

    if (piece.file) {
      await restoreFileParts(
        env.MAIL_STORAGE,
        c.get("user").id,
        target,
        piece.file,
        options
      );
    } else if (object) {
      await env.MAIL_STORAGE.put(target, object.body, options);
    }

    // A draft's file goes again unless a draft holds it: its draft line
    // comes first, so a draft that was skipped (the drafts limit, one already
    // there) leaves no stray file. The queue keeps keys a draft holds.
    if (piece.target === "draft" && mailbox) {
      await mailboxStub(env, mailbox.id).forgetDraftFiles([target]);
    }

    return restored(true);
  }

  if (!mailbox) return skipped("not a workspace line");
  const stub = mailboxStub(env, mailbox.id);

  if (piece.kind === "draft") {
    const draft = await parseObject(draftObject, object);

    if (!draft || !owner) return skipped("damaged");
    const { sourceMessageId, forwardedFiles, ...input } = draft;

    const status = await stub.restoreDraft(
      owner,
      {
        ...input,
        forwardedAttachmentIds: null,
        attachments: input.attachments.map((file) => ({
          ...file,
          r2Key: draftFileKey(mailbox.id, owner, file.uploadId),
        })),
      },
      {
        id: input.sourceEmailId
          ? await importedEmailId(`backup:${input.sourceEmailId}`)
          : null,
        messageId: sourceMessageId,
        forwardedFiles,
      }
    );

    if (status === "replyExists") {
      return skipped("conversation already has a reply draft");
    }

    return status === "limit"
      ? skipped("drafts limit")
      : restored(status === "saved");
  }

  const data = await parseObject(settingsObject, object);

  if (!data) return skipped("damaged");
  // A team address's own signature is the Teams screen's to change.
  const refused = data.signature ? lacking(c, [TEAMS_SCOPE]) : null;

  if (refused) return refused;
  const { signature: own, notifications, ...settings } = data;

  const people = await resolveBackedUpPeople(
    db,
    notifications.map(({ user }) => user)
  );

  const [mailboxSettings, kept, choices] = await Promise.all([
    stub.restoreSettings({
      ...settings,
      // As the mailbox's screen: never a block it may not hold.
      senders: settings.senders.filter(
        (sender) =>
          !sender.blockedAt ||
          !mailboxBlockRefused(mailbox.address, sender.address)
      ),
    }),
    own
      ? db
          .insert(signatures)
          .values({ ...own, mailboxId: mailbox.id })
          .onConflictDoNothing()
          .returning({ mailboxId: signatures.mailboxId })
      : [],
    Promise.all(
      notifications.map(({ user, enabled }) => {
        const userId = people.get(user);

        return userId
          ? db
              .insert(mailboxNotificationPreferences)
              .values({ mailboxId: mailbox.id, userId, enabled })
              .onConflictDoNothing()
              .returning({ userId: mailboxNotificationPreferences.userId })
          : [];
      })
    ),
  ]);

  if (mailboxSettings.skipped.length) {
    return skipped(mailboxSettings.skipped.join(", "));
  }

  return restored(
    mailboxSettings.changed || kept.length > 0 || choices.flat().length > 0
  );
}
