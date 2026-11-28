import { inJsonList } from "@open-workspace/core/module";
import { and, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";

import { replyThreadHeaders } from "../mail/rfc";
import { jmapState } from "./jmap-change-log";
import { emailPlacement } from "./jmap-store";
import {
  draftHtmlFallback,
  draftReplyParent,
  replySenderColumns,
} from "./mailbox-drafts";
import { drafts, emails } from "./schema";
import type { MailboxContext } from "./support";

/** Read the requested Email/get fields in batches, within the DO's SQL bind limit. */
export function jmapEmails(
  m: MailboxContext,
  userId: string,
  ids: string[],
  properties: readonly string[] | null = null
) {
  const wants = (...names: string[]) =>
    !properties || names.some((name) => properties.includes(name));

  const structure = wants("bodyStructure", "htmlBody");
  const text = structure || wants("textBody", "bodyValues");
  const files = wants("hasAttachment", "attachments", "bodyStructure");
  const dates = wants("receivedAt", "sentAt");
  const threadHeaders = wants("inReplyTo", "references");
  const messageIds = ids.filter((id) => !id.startsWith("drf_"));
  const draftIds = ids.filter((id) => id.startsWith("drf_"));

  const rows = messageIds.length
    ? m.db
        .select({
          id: emails.id,
          ...(wants("subject") && { subject: emails.subject }),
          ...(wants("preview") && { preview: emails.preview }),
          ...(wants("receivedAt") && { timelineAt: emails.timelineAt }),
          // Mail stored before sent_at and raw_size were kept has neither:
          // its own timestamp stands for one and its text and files for the
          // other, without a storage request per message.
          ...(wants("sentAt") && {
            sentAt:
              sql`coalesce(${emails.sentAt}, ${emails.timelineAt})`.mapWith(
                emails.sentAt
              ),
          }),
          ...(wants("size") && {
            rawSize: sql<number>`coalesce(${emails.rawSize},
              length(cast(coalesce(${emails.bodyText}, '') as blob)) +
              coalesce((select sum(value ->> 'size') from json_each(${emails.attachmentsJson})), 0))`.mapWith(
              Number
            ),
          }),
          ...(wants("threadId") && { conversationId: emails.conversationId }),
          ...(wants("messageId") && {
            messageIdHeader: emails.messageIdHeader,
          }),
          ...(wants("inReplyTo") && { inReplyToJson: emails.inReplyToJson }),
          ...(wants("references") && { referencesJson: emails.referencesJson }),
          ...(wants("from") && { fromJson: emails.fromJson }),
          ...(wants("to") && { toJson: emails.toJson }),
          ...(wants("cc") && { ccJson: emails.ccJson }),
          ...(wants("bcc") && { bccJson: emails.bccJson }),
          ...(wants("replyTo") && { replyToJson: emails.replyToJson }),
          ...(text && {
            direction: emails.direction,
            bodyText: emails.bodyText,
            quotedText: emails.quotedText,
          }),
          ...((structure || wants("bodyValues")) && {
            bodyHtmlR2Key: emails.bodyHtmlR2Key,
            requestFingerprint: emails.requestFingerprint,
          }),
          ...(files && { attachmentsJson: emails.attachmentsJson }),
        })
        .from(emails)
        .where(inJsonList(emails.id, messageIds))
        .all()
    : [];

  const byId = new Map(rows.map((row) => [row.id, row]));

  const placement = wants("mailboxIds", "keywords")
    ? emailPlacement(m.db, userId, messageIds)
    : null;

  const forwardBody = text || wants("preview", "size");
  const forwardContent = forwardBody || files;
  const source = alias(emails, "forward_source");

  const draftQuery = m.db
    .select({
      id: drafts.id,
      ...(wants("subject") && { subject: drafts.subject }),
      ...(dates && { updatedAt: drafts.updatedAt }),
      ...(wants("to") && { to: drafts.to }),
      ...(wants("cc") && { cc: drafts.cc }),
      ...(wants("bcc") && { bcc: drafts.bcc }),
      ...(wants("replyTo") && { replyTo: drafts.replyTo }),
      ...((text || wants("preview", "size")) && { bodyText: drafts.bodyText }),
      ...(forwardBody && {
        bodyHtml:
          structure || wants("bodyValues")
            ? drafts.bodyHtml
            : draftHtmlFallback,
      }),
      ...((files || forwardBody) && { attachments: drafts.attachments }),
      ...(forwardContent && {
        forwardId: source.id,
        sourceFiles: source.attachmentsJson,
        selectedIds: drafts.forwardedAttachmentIds,
      }),
      ...(forwardBody && {
        forwardBody: {
          id: source.id,
          fromJson: source.fromJson,
          toJson: source.toJson,
          ccJson: source.ccJson,
          subject: source.subject,
          timelineAt: source.timelineAt,
          direction: source.direction,
          bodyText: source.bodyText,
          quotedText: source.quotedText,
          preview: source.preview,
          bodyHtmlR2Key: source.bodyHtmlR2Key,
          requestFingerprint: source.requestFingerprint,
        },
      }),
      ...(wants("from") && {
        replySenderSource: replySenderColumns,
      }),
      ...(threadHeaders && {
        parentMessageId: emails.messageIdHeader,
        parentInReplyTo: emails.inReplyToJson,
        parentReferences: emails.referencesJson,
      }),
    })
    .from(drafts)
    .where(and(eq(drafts.userId, userId), inJsonList(drafts.id, draftIds)));

  // A reply inherits its sender and thread headers from its parent.
  const withHeaders =
    threadHeaders || wants("from")
      ? draftQuery.leftJoin(emails, draftReplyParent)
      : draftQuery;

  const withSource = forwardContent
    ? withHeaders
        .$dynamic()
        .leftJoin(
          source,
          and(eq(drafts.kind, "forward"), eq(drafts.sourceEmailId, source.id))
        )
    : withHeaders;

  const saved = draftIds.length ? withSource.all() : [];

  return {
    state: jmapState(m.db),
    emails: messageIds.flatMap((id) => {
      const email = byId.get(id);

      if (!email) return [];
      const place = placement?.get(id);

      return [{ email, mailboxIds: place?.mailboxIds, seen: place?.seen }];
    }),
    drafts: saved.map(
      ({ parentMessageId, parentInReplyTo, parentReferences, ...draft }) => ({
        ...draft,
        thread: replyThreadHeaders({
          messageIdHeader: parentMessageId ?? null,
          inReplyToJson: parentInReplyTo ?? [],
          referencesJson: parentReferences ?? [],
        }),
      })
    ),
  };
}

export type JmapEmailRow = ReturnType<typeof jmapEmails>["emails"][number];

export type JmapDraftRow = ReturnType<typeof jmapEmails>["drafts"][number];
