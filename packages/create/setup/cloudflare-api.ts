// Cloudflare account, zone and MX operations for setup. Authenticated with the
// credentials Alchemy resolved, so they see what the deploy will.
import { z } from "zod";

import type { CloudflareAuth } from "./alchemy-protocol.ts";
import type { Account, MxRecord, Zone } from "./domains.ts";

export const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

type MxBatch =
  | { deletes: Pick<MxRecord, "id">[] }
  | { posts: (Omit<MxRecord, "id"> & { type: "MX" })[] };

export type CloudflareApi = {
  accounts(): Promise<Account[]>;
  zones(accountId: string): Promise<Zone[]>;
  mxRecords(zoneId: string): Promise<MxRecord[]>;
  addMx(zoneId: string, records: MxRecord[]): Promise<void>;
  deleteMx(zoneId: string, records: MxRecord[]): Promise<void>;
};

export class CloudflareApiError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
  }
}

const statusSchema = z.object({
  success: z.boolean(),
  errors: z.array(z.object({ code: z.number(), message: z.string() })),
});

const envelopeSchema = statusSchema.extend({
  result: z.array(z.unknown()).nullable(),
  result_info: z
    .object({ page: z.number(), total_pages: z.number() })
    .partial()
    .optional(),
});

const accountSchema = z.object({ id: z.string(), name: z.string() });

const membershipSchema = z.object({
  status: z.string().optional(),
  account: accountSchema.nullable().optional(),
});

const zoneSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
});

export const mxSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  content: z.string(),
  priority: z.number().default(0),
  ttl: z.number().default(1),
  comment: z.string().nullable().optional(),
  tags: z.array(z.string()).optional(),
});

function headers(auth: CloudflareAuth) {
  const fields: Record<string, string> =
    auth.type === "token"
      ? { Authorization: `Bearer ${auth.token}` }
      : { "X-Auth-Key": auth.key, "X-Auth-Email": auth.email };

  return fields;
}

export function cloudflareApi(
  auth: CloudflareAuth,
  fetchImpl: Fetch = fetch,
  base = CLOUDFLARE_API
) {
  /** One page of a list endpoint: its items, parsed, and how many pages there are. */
  async function page<T>(path: string, item: z.ZodType<T>, number: number) {
    const url = new URL(`${base}${path}`);

    url.searchParams.set("page", String(number));

    const response = await fetchImpl(url.toString(), {
      headers: { ...headers(auth), Accept: "application/json" },
    });

    const body = envelopeSchema.safeParse(
      await response.json().catch(() => null)
    );

    if (!response.ok || !body.success || !body.data.success) {
      const reason = body.success
        ? body.data.errors.map((error) => error.message).join("; ")
        : "";

      throw new CloudflareApiError(
        `GET ${url.pathname} failed with HTTP ${response.status}${reason ? `: ${reason}` : ""}`,
        response.status
      );
    }

    return {
      items: z.array(item).parse(body.data.result ?? []),
      pages: body.data.result_info?.total_pages ?? 1,
    };
  }

  /** Every page of a list endpoint. */
  async function list<T>(path: string, item: z.ZodType<T>) {
    const first = await page(path, item, 1);

    const rest = await Promise.all(
      Array.from({ length: Math.max(0, first.pages - 1) }, (_, index) =>
        page(path, item, index + 2)
      )
    );

    return [first, ...rest].flatMap((result) => result.items);
  }

  // Cloudflare applies a DNS batch in a single transaction within the zone.
  async function batchMx(zoneId: string, changes: MxBatch) {
    const response = await fetchImpl(
      `${base}/zones/${encodeURIComponent(zoneId)}/dns_records/batch`,
      {
        method: "POST",
        headers: { ...headers(auth), "content-type": "application/json" },
        body: JSON.stringify(changes),
      }
    );

    const status = statusSchema.safeParse(
      await response.json().catch(() => null)
    );

    if (!response.ok || !status.success || !status.data.success) {
      const reason = status.success
        ? status.data.errors.map(({ message }) => message).join("; ")
        : "";

      throw new CloudflareApiError(
        `Could not update MX records (HTTP ${response.status}). ${reason}`,
        response.status
      );
    }
  }

  return {
    /**
     * Accounts the login reaches. Memberships list them for a user's OAuth
     * login; an account API token has none, so /accounts is the fallback
     * (as in Alchemy's own account picker).
     */
    async accounts() {
      const memberships = await list(
        "/memberships?per_page=50",
        membershipSchema
      ).catch(() => []);

      const accounts = memberships.flatMap((membership) =>
        membership.account &&
        (membership.status === undefined || membership.status === "accepted")
          ? [membership.account]
          : []
      );

      if (accounts.length > 0) return accounts;

      return list("/accounts?per_page=50", accountSchema);
    },

    zones(accountId) {
      return list(
        `/zones?per_page=50&account.id=${encodeURIComponent(accountId)}`,
        zoneSchema
      );
    },

    deleteMx(zoneId, records) {
      return batchMx(zoneId, { deletes: records.map(({ id }) => ({ id })) });
    },

    addMx(zoneId, records) {
      return batchMx(zoneId, {
        posts: records.map(
          ({ name, content, priority, ttl, comment, tags }) => ({
            type: "MX",
            name,
            content,
            priority,
            ttl,
            comment,
            tags,
          })
        ),
      });
    },

    mxRecords(zoneId) {
      return list(
        `/zones/${encodeURIComponent(zoneId)}/dns_records?type=MX&per_page=100`,
        mxSchema
      );
    },
  } satisfies CloudflareApi;
}
