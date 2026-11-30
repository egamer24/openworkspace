import { assertPublicUrl } from "@open-workspace/core/module";

import { repeatUntil } from "./repeat";

export const PROXYABLE_REMOTE_MEDIA_TYPES = new Set([
  "image/apng",
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
]);

export const MAX_REMOTE_PROXY_BYTES = 5 * 1024 * 1024;
export const REMOTE_PROXY_TIMEOUT_MS = 12_000;
export const REMOTE_PROXY_MAX_REDIRECTS = 3;

export function mediaType(contentType: string | null) {
  return contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

export function isProxyableRemoteMediaType(contentType: string | null) {
  const type = mediaType(contentType);

  if (PROXYABLE_REMOTE_MEDIA_TYPES.has(type)) return true;

  // Some CDNs send image/jpg; normalize already in set. image/x-png etc. rejected.
  return false;
}

export async function fetchProxiedRemoteMedia(remoteUrl: string) {
  let current = assertPublicUrl(remoteUrl);

  // The first request and each redirect hop, one after another.
  const media = await repeatUntil(REMOTE_PROXY_MAX_REDIRECTS + 1, async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REMOTE_PROXY_TIMEOUT_MS);
    let response: Response;

    try {
      response = await fetch(current.toString(), {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
          "user-agent": "OpenWorkspaceMailProxy/1.0",
        },
      });
    } finally {
      clearTimeout(timer);
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");

      if (!location) throw new Error("Remote redirect is missing a location");
      current = assertPublicUrl(new URL(location, current).toString());

      return undefined;
    }

    if (!response.ok) {
      throw new Error(`Remote fetch failed (${response.status})`);
    }

    if (!isProxyableRemoteMediaType(response.headers.get("content-type"))) {
      throw new Error("Remote content type is not an allowed image");
    }

    const lengthHeader = response.headers.get("content-length");

    if (lengthHeader && Number(lengthHeader) > MAX_REMOTE_PROXY_BYTES) {
      throw new Error("Remote content is too large");
    }

    const buffer = await response.arrayBuffer();

    if (buffer.byteLength > MAX_REMOTE_PROXY_BYTES) {
      throw new Error("Remote content is too large");
    }

    return {
      body: buffer,
      contentType: mediaType(response.headers.get("content-type")),
    };
  });

  if (!media) throw new Error("Too many remote redirects");

  return media;
}
