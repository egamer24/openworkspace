import { useEffect, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";

import {
  composerAttachmentLimitError,
  EMAIL_SERVICE_MAX_BYTES,
} from "../../shared/mail";
import {
  completeComposerUpload,
  createComposerUploadIntent,
  discardComposerUpload,
  isInlineComposerImage,
  uploadComposerFile,
  uploadContentType,
} from "./composer-upload-client";
import { createComposerUploadProgressStore } from "./composer-upload-progress";

export type ComposerAssetIntent = "attachment" | "inline";

type ComposerAssetStatus = "uploading" | "uploaded" | "error";

export type ComposerAsset = {
  id: string;
  uploadId: string | null;
  filename: string;
  contentType: string;
  size: number;
  intent: ComposerAssetIntent;
  contentId: string | null;
  previewUrl: string | null;
  status: ComposerAssetStatus;
  error: string | null;
};

/** An asset whose upload finished, so it has the upload's id. */
export type UploadedComposerAsset = ComposerAsset & { uploadId: string };

export function isUploadedAsset(
  asset: ComposerAsset
): asset is UploadedComposerAsset {
  return asset.status === "uploaded" && Boolean(asset.uploadId);
}

export type SubmittedComposerUpload = {
  uploadId: string;
  disposition: ComposerAssetIntent;
  contentId?: string;
};

export type ComposerSessionPhase =
  | "editing"
  | "preflighting"
  | "submitting"
  | "closed";

export function isComposerSessionBusy(phase: ComposerSessionPhase) {
  return phase === "preflighting" || phase === "submitting";
}

export type ForwardedAttachment = {
  id: string;
  filename: string;
  size: number;
};

type ComposerSessionSnapshot = {
  forwardedAttachments: readonly ForwardedAttachment[];
  /** Every asset still held, including those removed but kept for undo. */
  assets: readonly ComposerAsset[];
  /**
   * The assets the message holds: those the editor's document refers to.
   * Only these count against the limits, are saved and are sent.
   */
  documentAssetIds: ReadonlySet<string>;
  phase: ComposerSessionPhase;
  planError: boolean;
  linkedAssetIds: ReadonlySet<string>;
  linkedForwardedIds: ReadonlySet<string>;
};

type Listener = () => void;

const NO_FORWARDED_FILES: readonly ForwardedAttachment[] = [];
const EMPTY_LINKED_ASSETS: ReadonlySet<string> = new Set();

/**
 * Owns every attachment lifecycle transition. React and ProseMirror only read
 * projections of this state; neither keeps a second mutable upload record.
 */
export class ComposerSession {
  readonly progress = createComposerUploadProgressStore();

  private snapshot: ComposerSessionSnapshot = {
    forwardedAttachments: NO_FORWARDED_FILES,
    assets: [],
    documentAssetIds: EMPTY_LINKED_ASSETS,
    phase: "editing",
    planError: false,
    linkedAssetIds: EMPTY_LINKED_ASSETS,
    linkedForwardedIds: EMPTY_LINKED_ASSETS,
  };
  private readonly listeners = new Set<Listener>();
  private readonly files = new Map<string, File>();
  private readonly requests = new Map<string, XMLHttpRequest>();
  private readonly operations = new Map<string, string>();
  private claimedAssetIds: ReadonlySet<string> = EMPTY_LINKED_ASSETS;
  private planKey: string | null = null;
  private planReady = false;
  private submissionAttempt: { id: string; key: string } | null = null;
  private owners = 0;
  private disposed = false;

  /**
   * Whether closing keeps finished uploads, because a draft holds (or is
   * about to copy) them. Unkept uploads expire with `composer-uploads/`.
   */
  private retainUploads = false;

  constructor(
    readonly mailboxId: string,
    forwardedAttachments: readonly ForwardedAttachment[] = NO_FORWARDED_FILES,
    /** Uploaded assets a reopened draft brings back. */
    restoredAssets: readonly ComposerAsset[] = []
  ) {
    this.snapshot = {
      ...this.snapshot,
      assets: restoredAssets,
      forwardedAttachments,
      // The editor bookmarks every asset it opens with.
      documentAssetIds: new Set(restoredAssets.map((asset) => asset.id)),
    };
  }

  getSnapshot = () => this.snapshot;

  setRetainUploads(retain: boolean) {
    this.retainUploads = retain;
  }

  subscribe = (listener: Listener) => {
    this.listeners.add(listener);

    return () => this.listeners.delete(listener);
  };

  attach() {
    this.owners += 1;

    return () => {
      this.owners -= 1;
      queueMicrotask(() => {
        if (this.owners === 0) this.close();
      });
    };
  }

  getAsset(id: string) {
    return this.snapshot.assets.find((asset) => asset.id === id);
  }

  isLinked(id: string) {
    return this.snapshot.linkedAssetIds.has(id);
  }

  /** The assets the message holds (documentAssetIds), in upload order. */
  documentAssets() {
    const { assets, documentAssetIds } = this.snapshot;

    return assets.filter((asset) => documentAssetIds.has(asset.id));
  }

  /** The editor's document now refers to these assets. */
  setDocumentAssetIds = (assetIds: readonly string[]) => {
    const next = new Set(assetIds);

    if (setsEqual(next, this.snapshot.documentAssetIds)) return;
    this.publish({ ...this.snapshot, documentAssetIds: next });
  };

  removeForwardedAttachment(id: string) {
    if (this.snapshot.phase !== "editing") return;
    this.publish({
      ...this.snapshot,
      forwardedAttachments: this.snapshot.forwardedAttachments.filter(
        (file) => file.id !== id
      ),
    });
  }

  limitError() {
    return composerAttachmentLimitError([
      ...this.documentAssets(),
      ...this.snapshot.forwardedAttachments,
    ]);
  }

  addFiles(selected: Iterable<File>, intent: ComposerAssetIntent) {
    if (this.snapshot.phase !== "editing") {
      toast.error("Wait for the message to finish sending");

      return null;
    }

    const incoming = Array.from(selected);

    if (!incoming.length) return null;

    const accepted =
      intent === "inline" ? incoming.filter(isInlineComposerImage) : incoming;

    if (accepted.length !== incoming.length) {
      toast.error("Inline images must be PNG, JPEG, GIF, or WebP");
    }

    if (!accepted.length) return null;

    const limitError = composerAttachmentLimitError([
      ...this.documentAssets(),
      ...this.snapshot.forwardedAttachments,
      ...accepted.map((file) => ({ size: file.size })),
    ]);

    if (limitError) {
      toast.error(limitError);

      return null;
    }

    const uploads = accepted.map((file) => {
      const id = crypto.randomUUID();
      this.files.set(id, file);

      const asset: ComposerAsset = {
        id,
        uploadId: null,
        filename: file.name || "attachment",
        contentType: uploadContentType(file),
        size: file.size,
        intent,
        contentId:
          intent === "inline" ? `inline-${id}@openworkspace.local` : null,
        // Files larger than the transport ceiling can only become links. Do
        // not ask the browser to decode a potentially 500 MB image meanwhile.
        previewUrl:
          intent === "inline" && file.size <= EMAIL_SERVICE_MAX_BYTES
            ? URL.createObjectURL(file)
            : null,
        status: "uploading",
        error: null,
      };

      return { asset, file };
    });

    const pending = uploads.map(({ asset }) => asset);

    this.publish({
      ...this.snapshot,
      assets: [...this.snapshot.assets, ...pending],
    });

    for (const { asset, file } of uploads) {
      void this.startUpload(asset.id, file);
    }

    return pending;
  }

  retry = async (assetId: string) => {
    if (this.snapshot.phase !== "editing") {
      toast.error("Wait for the message to finish sending");

      return null;
    }

    const asset = this.getAsset(assetId);
    const file = this.files.get(assetId);

    if (!asset || !file || this.operations.has(assetId)) return null;
    const operationId = crypto.randomUUID();
    this.operations.set(assetId, operationId);
    this.requests.get(assetId)?.abort();
    this.requests.delete(assetId);
    this.replaceAsset(assetId, {
      ...asset,
      uploadId: null,
      status: "uploading",
      error: null,
    });

    if (asset.uploadId) await this.safeDiscard(asset.uploadId);

    if (!this.isCurrent(assetId, operationId)) return null;
    this.operations.delete(assetId);

    return this.startUpload(assetId, file);
  };

  remove = (assetId: string) => {
    if (this.snapshot.phase !== "editing") {
      toast.error("Wait for the message to finish sending");

      return;
    }

    const asset = this.getAsset(assetId);

    if (!asset) return;
    this.operations.delete(assetId);
    this.requests.get(assetId)?.abort();
    this.requests.delete(assetId);
    this.files.delete(assetId);
    this.progress.delete(assetId);

    if (asset.previewUrl) URL.revokeObjectURL(asset.previewUrl);

    if (asset.uploadId) void this.safeDiscard(asset.uploadId);
    const linkedAssetIds = new Set(this.snapshot.linkedAssetIds);
    linkedAssetIds.delete(assetId);
    this.publish({
      ...this.snapshot,
      assets: this.snapshot.assets.filter(
        (candidate) => candidate.id !== assetId
      ),
      linkedAssetIds,
    });
  };

  beginPlan(planKey: string) {
    if (
      this.snapshot.phase === "submitting" ||
      this.snapshot.phase === "closed"
    ) {
      return false;
    }

    if (this.planKey === planKey && this.planReady) return false;
    this.planKey = planKey;
    this.planReady = false;

    return true;
  }

  resolvePlan(
    planKey: string,
    linkedAssetIds: Iterable<string>,
    linkedForwardedIds: ReadonlySet<string>
  ) {
    if (this.planKey !== planKey) return false;
    this.planReady = true;
    const nextLinkedAssetIds = new Set(linkedAssetIds);

    const linkedAssetsChanged = !setsEqual(
      this.snapshot.linkedAssetIds,
      nextLinkedAssetIds
    );

    if (
      !this.snapshot.planError &&
      !linkedAssetsChanged &&
      setsEqual(this.snapshot.linkedForwardedIds, linkedForwardedIds)
    ) {
      return true;
    }

    this.publish({
      ...this.snapshot,
      planError: false,
      linkedForwardedIds,
      linkedAssetIds: linkedAssetsChanged
        ? nextLinkedAssetIds
        : this.snapshot.linkedAssetIds,
    });

    return true;
  }

  failPlan(planKey: string) {
    if (this.planKey !== planKey) return;
    this.planReady = false;

    if (this.snapshot.planError) return;
    this.publish({ ...this.snapshot, planError: true });
  }

  beginPreflight() {
    if (this.snapshot.phase !== "editing") return false;
    this.publish({ ...this.snapshot, phase: "preflighting" });

    return true;
  }

  cancelPreflight() {
    if (this.snapshot.phase !== "preflighting" || this.disposed) return;
    this.publish({ ...this.snapshot, phase: "editing" });
  }

  beginSubmission(assetIds: Iterable<string>, submissionKey: string) {
    if (this.snapshot.phase !== "preflighting") return null;
    this.claimedAssetIds = new Set(assetIds);

    if (this.submissionAttempt?.key !== submissionKey) {
      this.submissionAttempt = {
        id: crypto.randomUUID(),
        key: submissionKey,
      };
    }

    this.publish({ ...this.snapshot, phase: "submitting" });

    return this.submissionAttempt.id;
  }

  hasUnconfirmedSubmission() {
    return this.submissionAttempt !== null;
  }

  releaseSubmission(preserveAttempt = false) {
    const claimed = this.claimedAssetIds;
    this.claimedAssetIds = EMPTY_LINKED_ASSETS;

    if (!preserveAttempt) this.submissionAttempt = null;

    if (this.disposed) {
      for (const asset of this.snapshot.assets) {
        if (claimed.has(asset.id) && asset.uploadId) {
          void this.safeDiscard(asset.uploadId);
        }
      }

      return;
    }

    this.publish({ ...this.snapshot, phase: "editing" });
  }

  completeSubmission() {
    const claimed = this.claimedAssetIds;
    this.claimedAssetIds = EMPTY_LINKED_ASSETS;
    this.submissionAttempt = null;
    // Accepted uploads are now Worker-owned. Only retained undo assets that
    // were not part of the frozen submission snapshot are client-cleaned.
    this.disposeAssets((asset) => !claimed.has(asset.id));
    this.publish({ ...this.snapshot, assets: [], phase: "closed" });
    this.disposed = true;
  }

  close = () => {
    if (this.disposed) return;
    this.disposed = true;
    const claimed = this.claimedAssetIds;
    const { documentAssetIds } = this.snapshot;
    // A saved draft holds only the files still in the message.
    this.disposeAssets(
      (asset) =>
        !claimed.has(asset.id) &&
        !(this.retainUploads && documentAssetIds.has(asset.id))
    );
    this.publish({ ...this.snapshot, phase: "closed" });
  };

  private startUpload = async (assetId: string, file: File) => {
    const operationId = crypto.randomUUID();
    this.operations.set(assetId, operationId);
    let uploadId: string | null = null;

    try {
      const asset = this.getAsset(assetId);

      if (!asset) return null;

      const intent = await createComposerUploadIntent(this.mailboxId, {
        filename: asset.filename,
        contentType: asset.contentType,
        size: asset.size,
      });

      uploadId = intent.upload.id;

      if (!this.isCurrent(assetId, operationId)) {
        await this.safeDiscard(uploadId);

        return null;
      }

      this.replaceAsset(assetId, { ...asset, uploadId });
      await uploadComposerFile(
        intent.upload.uploadUrl,
        intent.upload.headers,
        file,
        (progress) => {
          if (this.isCurrent(assetId, operationId)) {
            this.progress.set(assetId, progress);
          }
        },
        (request) => {
          if (this.isCurrent(assetId, operationId)) {
            this.requests.set(assetId, request);
          } else {
            request.abort();
          }
        }
      );
      await completeComposerUpload(this.mailboxId, uploadId);
      this.requests.delete(assetId);

      if (!this.isCurrent(assetId, operationId)) {
        // A DELETE issued during close can finish before /complete seals its
        // immutable object. This second idempotent DELETE closes that race.
        await this.safeDiscard(uploadId);

        return null;
      }

      const current = this.getAsset(assetId);

      if (!current) {
        await this.safeDiscard(uploadId);

        return null;
      }

      const completed: ComposerAsset = {
        ...current,
        uploadId,
        status: "uploaded",
        error: null,
      };

      this.replaceAsset(assetId, completed);

      return completed;
    } catch (error) {
      this.requests.delete(assetId);

      if (!this.isCurrent(assetId, operationId)) {
        if (uploadId) await this.safeDiscard(uploadId);

        return null;
      }

      if (error instanceof DOMException && error.name === "AbortError") {
        return null;
      }

      const current = this.getAsset(assetId);

      if (!current) return null;
      this.replaceAsset(assetId, {
        ...current,
        uploadId,
        status: "error",
        error:
          error instanceof Error ? error.message : "Attachment upload failed",
      });

      return null;
    } finally {
      if (this.operations.get(assetId) === operationId) {
        this.operations.delete(assetId);
      }
    }
  };

  private isCurrent(assetId: string, operationId: string) {
    return (
      !this.disposed &&
      this.operations.get(assetId) === operationId &&
      Boolean(this.getAsset(assetId))
    );
  }

  private replaceAsset(assetId: string, next: ComposerAsset) {
    if (!this.getAsset(assetId)) return;
    this.publish({
      ...this.snapshot,
      assets: this.snapshot.assets.map((asset) =>
        asset.id === assetId ? next : asset
      ),
    });
  }

  private disposeAssets(shouldDiscard: (asset: ComposerAsset) => boolean) {
    this.operations.clear();

    for (const request of this.requests.values()) request.abort();
    this.requests.clear();

    for (const asset of this.snapshot.assets) {
      this.files.delete(asset.id);
      this.progress.delete(asset.id);

      if (asset.previewUrl) URL.revokeObjectURL(asset.previewUrl);

      if (shouldDiscard(asset) && asset.uploadId) {
        void this.safeDiscard(asset.uploadId);
      }
    }
  }

  private async safeDiscard(uploadId: string) {
    try {
      await discardComposerUpload(this.mailboxId, uploadId);
    } catch {
      // R2 lifecycle expiration is the final safety net for failed cleanup.
    }
  }

  private publish(next: ComposerSessionSnapshot) {
    this.snapshot = next;

    for (const listener of this.listeners) listener();
  }
}

function setsEqual<T>(left: ReadonlySet<T>, right: ReadonlySet<T>) {
  if (left.size !== right.size) return false;

  for (const value of left) {
    if (!right.has(value)) return false;
  }

  return true;
}

export function useComposerSession(
  mailboxId: string,
  forwardedAttachments?: readonly ForwardedAttachment[],
  restoredAssets?: readonly ComposerAsset[]
) {
  // One session for the composer's lifetime: created once, never replaced.
  // oxlint-disable-next-line react/hook-use-state -- the lazy initializer keeps one instance; there is nothing to set
  const [session] = useState(
    () => new ComposerSession(mailboxId, forwardedAttachments, restoredAssets)
  );

  const snapshot = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot
  );

  useEffect(() => session.attach(), [session]);

  return { session, snapshot };
}
