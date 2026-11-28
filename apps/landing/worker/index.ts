// An explicit Markdown preference opts into the alternate. Generic clients get HTML.
function wantsMarkdown(accept: string) {
  const weights = new Map<string, number>();

  for (const range of accept.toLowerCase().split(",")) {
    const [media, ...parameters] = range.trim().split(";");
    const q = parameters.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const weight = q === undefined ? 1 : Number(q.slice(2));

    if (Number.isFinite(weight) && weight >= 0 && weight <= 1) {
      weights.set(
        media.trim(),
        Math.max(weights.get(media.trim()) ?? 0, weight)
      );
    }
  }

  const markdown = weights.get("text/markdown") ?? 0;

  const html =
    weights.get("text/html") ??
    weights.get("text/*") ??
    weights.get("*/*") ??
    0;

  return markdown > 0 && markdown >= html;
}

type Assets = { fetch(request: Request): Promise<Response> };

export default {
  async fetch(request: Request, env: { ASSETS: Assets }) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/u, "");
    const direct = path.endsWith(".md");
    const page = !path.split("/").at(-1)?.includes(".");
    const read = request.method === "GET" || request.method === "HEAD";

    if (!read || !(page || direct)) return env.ASSETS.fetch(request);

    const markdown =
      direct || wantsMarkdown(request.headers.get("accept") ?? "");

    if (markdown && !direct) url.pathname = `${path || "/index"}.md`;
    const asset = await env.ASSETS.fetch(new Request(url, request));
    const headers = new Headers(asset.headers);

    if (page) headers.append("Vary", "Accept");

    if (direct) headers.set("X-Robots-Tag", "noindex");

    if (markdown && asset.status === 404) {
      headers.delete("content-length");
      headers.delete("etag");
      headers.set("content-type", "text/markdown; charset=utf-8");

      return new Response(
        request.method === "HEAD" ? null : "# Page not found\n",
        { status: 404, headers }
      );
    }

    if (markdown && (asset.ok || asset.status === 304)) {
      headers.set("content-type", "text/markdown; charset=utf-8");
    }

    return new Response(asset.body, { status: asset.status, headers });
  },
};
