import * as dns from "@distilled.cloud/cloudflare/dns";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

/*
 * A TXT record of `v=<version>; tag=value; ...` tags, as DMARC (`_dmarc`)
 * and TLS reporting (`_smtp._tls`) are, written into whatever the zone has
 * at the name instead of beside it: a name with two such records counts as
 * having none. The workspace adds its tags and its report addresses; the
 * rest of the record (a policy someone set, others' report addresses) stays.
 */

export type TagRecordProps = {
  zoneId: string;
  /** The record's full name, e.g. `_dmarc.example.com`. */
  name: string;
  /** The `v=` tag, e.g. `DMARC1`. */
  version: string;
  /** Tags set to these values. */
  set?: Record<string, string>;
  /** Tags given these values only when the record has none of its own. */
  defaults?: Record<string, string>;
  /** Comma-separated tags (`rua`) these values are added to. */
  append?: Record<string, string[]>;
  /**
   * Whether to make the record when the name has none (default true): a
   * subdomain without its own DMARC record has its parent's policy, which
   * a new one would replace.
   */
  create?: boolean;
};

export type TagRecord = Resource<
  "OpenWorkspace.TagRecord",
  TagRecordProps,
  {
    zoneId: string;
    recordId: string;
    content: string;
    /** Whether this created the record, rather than writing into one there. */
    created: boolean;
    /** What `append` added that the record didn't have, to take back when it changes or goes. */
    appended: Record<string, string[]>;
    /** The record as it would be with nothing set or added: what's left of one it made that no one used. */
    bare: string;
  }
>;

export const TagRecord = Resource<TagRecord>("OpenWorkspace.TagRecord");

/** A name with more than one record of the version: nothing to write into. */
export class AmbiguousTagRecord extends Data.TaggedError("AmbiguousTagRecord")<{
  message: string;
}> {}

/** A TXT record's text: Cloudflare gives it quoted, long ones in several parts. */
export function txtText(content: string) {
  return content.replaceAll(/"\s*"/gu, "").replaceAll(/^"|"$/gu, "");
}

/** TXT content for `text`: quoted, in strings of at most 255 characters, as DNS holds them. */
export function txtContent(text: string) {
  return (text.match(/.{1,255}/gsu) ?? [""])
    .map((part) => `"${part}"`)
    .join(" ");
}

/** `v=X; a=1; b=2` as ordered tags; tag names lowercased. */
export function parseTags(text: string) {
  const tags = new Map<string, string>();

  for (const part of text.split(";")) {
    const at = part.indexOf("=");

    if (at > 0) {
      tags.set(
        part.slice(0, at).trim().toLowerCase(),
        part.slice(at + 1).trim()
      );
    }
  }

  return tags;
}

export function formatTags(tags: Map<string, string>) {
  return [...tags].map(([tag, value]) => `${tag}=${value}`).join("; ");
}

const listOf = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

/**
 * The record's tags once the workspace's are in: `version` first, `set`
 * over what's there, `defaults` where nothing is, `append`'s values added
 * to their lists and `retract`'s (what it added before and no longer
 * does) taken out. `set` and `defaults` tags come right after `version`,
 * as DMARC's `p` must.
 */
export function mergeTags(input: {
  existing: string | null;
  version: string;
  set?: Record<string, string>;
  defaults?: Record<string, string>;
  append?: Record<string, string[]>;
  retract?: Record<string, string[]>;
}) {
  const tags = new Map([["v", input.version]]);

  for (const [tag, value] of parseTags(input.existing ?? "")) {
    if (tag !== "v") tags.set(tag, value);
  }

  for (const [tag, value] of Object.entries(input.defaults ?? {})) {
    if (!tags.has(tag)) tags.set(tag, value);
  }

  for (const [tag, value] of Object.entries(input.set ?? {})) {
    tags.set(tag, value);
  }

  const tagNames = new Set([
    ...Object.keys(input.append ?? {}),
    ...Object.keys(input.retract ?? {}),
  ]);

  for (const tag of tagNames) {
    const add = input.append?.[tag] ?? [];

    const drop = new Set(
      (input.retract?.[tag] ?? [])
        .filter((value) => !add.includes(value))
        .map((value) => value.toLowerCase())
    );

    const list = listOf(tags.get(tag)).filter(
      (value) => !drop.has(value.toLowerCase())
    );

    for (const value of add) {
      if (!list.some((item) => item.toLowerCase() === value.toLowerCase())) {
        list.push(value);
      }
    }

    if (list.length) tags.set(tag, list.join(","));
    else tags.delete(tag);
  }

  const first = new Set([
    "v",
    ...Object.keys(input.set ?? {}),
    ...Object.keys(input.defaults ?? {}),
  ]);

  return formatTags(
    new Map([
      ...[...tags].filter(([tag]) => first.has(tag)),
      ...[...tags].filter(([tag]) => !first.has(tag)),
    ])
  );
}

/**
 * The zone's records at `name`: its `v=<version>` TXT records, and whether
 * a CNAME hands the name to someone else (a hosted DMARC service).
 */
const recordsAt = (zoneId: string, name: string, version: string) =>
  dns.listRecords.items({ zoneId, name: { exact: name } }).pipe(
    Stream.runCollect,
    Effect.map((chunk) => {
      const records = Array.from(chunk).filter(
        (record) => record.name === name
      );

      return {
        delegated: records.some((record) => record.type === "CNAME"),
        found: records.flatMap((record) => {
          const text = txtText(String(record.content ?? ""));

          return record.type === "TXT" &&
            record.id &&
            parseTags(text).get("v")?.toLowerCase() === version.toLowerCase()
            ? [
                {
                  id: record.id,
                  text,
                  // Kept as the owner set them when the content changes.
                  ttl: record.ttl,
                  comment: record.comment ?? undefined,
                  tags: record.tags ?? undefined,
                },
              ]
            : [];
        }),
      };
    })
  );

const tagRecordProvider = Provider.succeed(TagRecord, {
  reconcile: Effect.fn(function* ({
    news,
    output,
  }: {
    news: TagRecordProps;
    output?: TagRecord["Attributes"];
  }) {
    const { delegated, found } = yield* recordsAt(
      news.zoneId,
      news.name,
      news.version
    );

    // Someone else answers for the name, or it has no record to write into
    // and shouldn't get one.
    if (delegated || (!found.length && news.create === false)) {
      yield* Effect.logWarning(
        delegated
          ? `${news.name} is a CNAME, so the workspace's report address isn't in it. Add it at the service the CNAME points to.`
          : `${news.name} has no record of its own, so the one it inherits is left as it is.`
      );

      return {
        zoneId: news.zoneId,
        recordId: "",
        content: "",
        created: false,
        appended: {},
        bare: "",
      };
    }

    if (found.length > 1) {
      return yield* new AmbiguousTagRecord({
        message: `${news.name} has ${found.length} v=${news.version} records, and receivers ignore a name with more than one. Delete all but one.`,
      });
    }

    const [existing] = found;
    // What it added before is in this record only if it is the same one.
    const same = existing !== undefined && existing.id === output?.recordId;
    const before = same ? output?.appended : undefined;

    const content = mergeTags({
      existing: existing?.text ?? null,
      version: news.version,
      set: news.set,
      defaults: news.defaults,
      append: news.append,
      retract: before,
    });

    const body = {
      zoneId: news.zoneId,
      name: news.name,
      type: "TXT" as const,
      content: txtContent(content),
      ttl: 1 as const,
    };

    const record = existing
      ? existing.text === content
        ? { id: existing.id }
        : yield* dns.updateRecord({
            ...body,
            dnsRecordId: existing.id,
            ttl: existing.ttl,
            comment: existing.comment,
            tags: existing.tags,
          })
      : yield* dns.createRecord(body);

    return {
      zoneId: news.zoneId,
      recordId: String(record.id),
      content,
      // A record it made, now or before, and not one put in its place since.
      created: existing ? same && output?.created === true : true,
      appended: Object.fromEntries(
        Object.entries(news.append ?? {}).map(([tag, values]) => {
          const had = new Set(
            listOf(parseTags(existing?.text ?? "").get(tag)).map((value) =>
              value.toLowerCase()
            )
          );

          const added = new Set(before?.[tag]);

          return [
            tag,
            values.filter(
              (value) => added.has(value) || !had.has(value.toLowerCase())
            ),
          ];
        })
      ),
      bare: mergeTags({
        existing: null,
        version: news.version,
        defaults: news.defaults,
      }),
    };
  }),

  // Taken out of the code: the record loses the report addresses it added,
  // its policy and the rest kept, a policy `set` put there included; one it
  // created with only its defaults left goes.
  delete: Effect.fn(function* ({
    output,
  }: {
    output: TagRecord["Attributes"];
  }) {
    if (!output.recordId) return;

    const current = yield* dns
      .getRecord({ zoneId: output.zoneId, dnsRecordId: output.recordId })
      .pipe(Effect.catchTag("RecordNotFound", () => Effect.succeed(null)));

    if (!current) return;
    const text = txtText(String(current.content ?? ""));
    const version = parseTags(text).get("v") ?? "";

    const left = mergeTags({
      existing: text,
      version,
      retract: output.appended,
    });

    if (output.created && left === output.bare) {
      yield* dns
        .deleteRecord({ zoneId: output.zoneId, dnsRecordId: output.recordId })
        .pipe(Effect.catchTag("RecordNotFound", () => Effect.void));

      return;
    }

    if (left === text) return;

    yield* dns.updateRecord({
      zoneId: output.zoneId,
      dnsRecordId: output.recordId,
      name: String(current.name),
      type: "TXT",
      content: txtContent(left),
      ttl: current.ttl,
      comment: current.comment ?? undefined,
      tags: current.tags ?? undefined,
    });
  }),

  read: ({ output }: { output?: TagRecord["Attributes"] }) =>
    Effect.succeed(output),
  list: () => Effect.succeed([]),
});

/** The provider for `TagRecord`. */
export const tagRecordProviders = () => tagRecordProvider;
