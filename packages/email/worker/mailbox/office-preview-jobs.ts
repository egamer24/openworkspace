import { asc, eq, inArray, lte, sql } from "drizzle-orm";

import {
  MAX_OFFICE_PREVIEW_BYTES,
  officePreviewExtension,
} from "../../shared/office-preview";
import type { OfficePreviewJob } from "../../shared/office-preview";
import { pendingOfficePreviews } from "./schema";
import type { NewEmail } from "./schema";
import type { MailboxDatabase } from "./support";
import { retryDelay } from "./support";

export function prepareOfficePreviews(email: NewEmail) {
  return {
    ...email,
    attachmentsJson: email.attachmentsJson?.map((file) => ({
      ...file,
      pdfPreviewStatus: officePreviewExtension(file.filename)
        ? file.size <= MAX_OFFICE_PREVIEW_BYTES
          ? "pending"
          : "failed"
        : undefined,
    })),
  } satisfies NewEmail;
}

export function hasPendingOfficePreviews(email: NewEmail) {
  return (
    email.attachmentsJson?.some(
      (file) => file.pdfPreviewStatus === "pending"
    ) ?? false
  );
}

export function insertOfficePreviewJobs(
  db: Pick<MailboxDatabase, "insert">,
  email: NewEmail
) {
  for (const file of email.attachmentsJson ?? []) {
    if (file.pdfPreviewStatus !== "pending") continue;
    db.insert(pendingOfficePreviews)
      .values({
        sourceKey: file.r2Key,
        emailId: email.id,
        attachmentId: file.id,
        nextAttemptAt: new Date(),
      })
      .onConflictDoNothing()
      .run();
  }
}

export async function dispatchOfficePreviewJobs(
  db: MailboxDatabase,
  env: Env,
  mailboxId: string
) {
  const jobs = db
    .select({
      sourceKey: pendingOfficePreviews.sourceKey,
      messageId: pendingOfficePreviews.emailId,
      attachmentId: pendingOfficePreviews.attachmentId,
      attempts: pendingOfficePreviews.attempts,
    })
    .from(pendingOfficePreviews)
    .where(lte(pendingOfficePreviews.nextAttemptAt, new Date()))
    .orderBy(asc(pendingOfficePreviews.nextAttemptAt))
    .limit(10)
    .all();

  if (!jobs.length) return;

  try {
    await env.OFFICE_PREVIEWS.sendBatch(
      jobs.map((job) => ({
        body: {
          mailboxId,
          messageId: job.messageId,
          attachmentId: job.attachmentId,
          sourceKey: job.sourceKey,
        } satisfies OfficePreviewJob,
      }))
    );

    db.delete(pendingOfficePreviews)
      .where(
        inArray(
          pendingOfficePreviews.sourceKey,
          jobs.map((job) => job.sourceKey)
        )
      )
      .run();
  } catch (error) {
    for (const job of jobs) {
      db.update(pendingOfficePreviews)
        .set({
          attempts: sql`${pendingOfficePreviews.attempts} + 1`,
          nextAttemptAt: new Date(Date.now() + retryDelay(job.attempts + 1)),
        })
        .where(eq(pendingOfficePreviews.sourceKey, job.sourceKey))
        .run();
    }

    console.error("Could not queue Office previews", error);
  }
}

export function nextOfficePreviewAttempt(db: MailboxDatabase) {
  return db
    .select({ at: pendingOfficePreviews.nextAttemptAt })
    .from(pendingOfficePreviews)
    .orderBy(asc(pendingOfficePreviews.nextAttemptAt))
    .limit(1)
    .get()
    ?.at.getTime();
}
