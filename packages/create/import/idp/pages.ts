import { z } from "zod";

import { readDirectoryPage } from "../directory/read.ts";
import type { Fetch } from "../oauth.ts";

/** Graph's nextLink and Okta's Link header are opaque. Credentials stay on the source origin. */
export async function readPages<T>(
  url: URL,
  authorization: string,
  item: z.ZodType<T>,
  fetchImpl: Fetch,
  graph: boolean
) {
  const entries: T[] = [];
  const { origin } = url;
  let next: URL | undefined = url;
  const seen = new Set<string>();

  while (next) {
    if (next.origin !== origin || seen.has(next.href)) {
      throw new Error("Invalid directory pagination link");
    }

    seen.add(next.href);

    // oxlint-disable-next-line no-await-in-loop -- the response supplies the next URL
    const response = await readDirectoryPage(fetchImpl, next.href, {
      headers: { authorization, accept: "application/json" },
      redirect: "error",
    });

    if (!response.ok) {
      throw new Error(
        `Reading ${next.pathname} failed (HTTP ${response.status}). Check source permissions or retry later.`
      );
    }

    // oxlint-disable-next-line no-await-in-loop -- parse this page before reading its continuation
    const body: unknown = await response.json();

    if (graph) {
      const page = z
        .object({
          value: z.array(item),
          "@odata.nextLink": z.string().optional(),
        })
        .parse(body);

      entries.push(...page.value);
      next = page["@odata.nextLink"]
        ? new URL(page["@odata.nextLink"])
        : undefined;
    } else {
      entries.push(...z.array(item).parse(body));

      const href = /<([^>]+)>\s*;\s*rel="next"/u.exec(
        response.headers.get("link") ?? ""
      )?.[1];

      next = href ? new URL(href, next) : undefined;
    }
  }

  return entries;
}
