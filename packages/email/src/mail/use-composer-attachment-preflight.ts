import { required } from "@open-workspace/core/shared";
import { useDebouncedValue, responseJson } from "@open-workspace/core/ui";
import { useEffect, useEffectEvent } from "react";

import type { ReplyActionMode } from "../../shared/mail";
import type { StoredImageRef } from "../../shared/rich-content";
import { mailApi } from "../lib/mail-api";
import type { ComposerAsset, ComposerSession } from "./composer-session";

export type PreflightContext = {
  mailboxId: string;
  bodyText: string;
  bodyHtml?: string;
  storedImages: StoredImageRef[];
} & (
  | {
      kind: "compose";
      subject: string;
    }
  | {
      kind: "forward";
      forwardedAttachmentIds?: string[];
      sourceEmailId: string;
    }
  | {
      kind: "reply";
      sourceEmailId: string;
      mode: ReplyActionMode;
      cc: string[];
      bcc: string[];
    }
);

function composerPlanKey(
  context: PreflightContext,
  assets: readonly ComposerAsset[]
) {
  return JSON.stringify([
    context,
    assets.map((asset) => [
      asset.id,
      asset.uploadId,
      asset.intent,
      asset.contentId,
    ]),
  ]);
}

async function preflightComposerAttachments(
  context: PreflightContext,
  assets: readonly ComposerAsset[],
  signal?: AbortSignal
) {
  return responseJson(
    await mailApi.api.mail["attachment-preflight"].$post(
      {
        json: {
          ...context,
          attachments: assets.map((asset) => ({
            uploadId: required(
              asset.uploadId,
              "Attachments are preflighted once uploaded"
            ),
            disposition: asset.intent,
            // JSON leaves an undefined content ID out.
            contentId: asset.contentId || undefined,
          })),
        },
      },
      { init: { signal } }
    )
  );
}

/**
 * Fetches and publishes one revision-tagged plan. Both the debounced preview
 * and the final send check use this path, so they cannot drift apart.
 */
export async function resolveComposerAttachmentPlan(
  session: ComposerSession,
  context: PreflightContext,
  assets: readonly ComposerAsset[],
  signal?: AbortSignal
) {
  const planKey = composerPlanKey(context, assets);

  if (!session.beginPlan(planKey)) return;

  try {
    const result = await preflightComposerAttachments(context, assets, signal);
    const linkedUploadIds = new Set(result.linkedUploadIds);
    session.resolvePlan(
      planKey,
      assets.flatMap((asset) =>
        asset.uploadId && linkedUploadIds.has(asset.uploadId) ? [asset.id] : []
      ),
      new Set(result.linkedForwardedIds)
    );
  } catch (error) {
    if (!signal?.aborted) session.failPlan(planKey);
    throw error;
  }
}

/**
 * Preflight only publishes a revision-tagged delivery plan to the session.
 * ProseMirror subscribes to that plan directly, so React never rewrites nodes.
 */
export function useComposerAttachmentPreflight(
  session: ComposerSession,
  context: PreflightContext,
  assets: readonly ComposerAsset[],
  active = true
) {
  const hasAttachments =
    assets.length > 0 ||
    (context.kind === "forward" &&
      context.forwardedAttachmentIds?.length !== 0);

  const requestKey = hasAttachments ? composerPlanKey(context, assets) : "";
  const debouncedRequestKey = useDebouncedValue(requestKey, 750);

  // Reads this render's context and assets, which requestKey names.
  const resolvePlan = useEffectEvent((signal: AbortSignal) => {
    if (!hasAttachments || assets.some((asset) => !asset.uploadId)) return;
    void resolveComposerAttachmentPlan(session, context, assets, signal).catch(
      (error) => {
        // Background preflight is advisory. Final submission reports failures.
        if (!signal.aborted) console.warn("Attachment preflight failed", error);
      }
    );
  });

  useEffect(() => {
    if (!active) return;
    session.beginPlan(requestKey);

    if (!hasAttachments) session.resolvePlan(requestKey, [], new Set());
  }, [active, hasAttachments, requestKey, session]);

  useEffect(() => {
    if (!active || requestKey !== debouncedRequestKey) return;
    const controller = new AbortController();
    resolvePlan(controller.signal);

    return () => controller.abort();
  }, [active, debouncedRequestKey, requestKey]);
}
