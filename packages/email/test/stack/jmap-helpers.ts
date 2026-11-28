import { expect } from "bun:test";

import { required } from "@open-workspace/core/shared";
import { MCP_TEST_ORIGIN as origin } from "@open-workspace/core/testing";
import { z } from "zod";

import { jsonValue } from "./json.ts";
import type { JsonValue } from "./json.ts";
import { worker } from "./workspace.ts";

/** A JMAP method call or response: name, arguments, call id. */
export type MethodCall = [
  name: string,
  args: Record<string, JsonValue>,
  id: string,
];

const invocation = z.tuple([z.string(), z.looseObject({}), z.string()]);

type Invocation = z.output<typeof invocation>;

const jmapResponse = z.object({ methodResponses: z.array(invocation) });

/** A /get answer: the objects found. */
export const getResult = z.looseObject({ list: z.array(z.looseObject({})) });

/** The arguments of a method response, which the test expects to be there, parsed with `schema`. */
export function result<S extends z.ZodType>(
  response: Invocation | undefined,
  schema: S
) {
  return schema.parse(required(response, "a method response")[1]);
}

/** The arguments of a method response the test expects to be there. */
export function args(response: Invocation | undefined) {
  return required(response, "a method response")[1];
}

export async function jmap(token: string, methodCalls: MethodCall[]) {
  const response = await worker.fetch(
    new Request(`${origin}/jmap/api`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        using: [
          "urn:ietf:params:jmap:core",
          "urn:ietf:params:jmap:mail",
          "urn:ietf:params:jmap:submission",
        ],
        methodCalls,
      }),
    })
  );

  const body = jsonValue.parse(await response.json());

  expect(response.status, JSON.stringify(body)).toBe(200);

  return jmapResponse.parse(body).methodResponses;
}

const partSchema = z.object({
  blobId: z.string(),
  size: z.number(),
  type: z.string(),
});

export const firstPart = z.tuple([partSchema]).rest(partSchema);

/** Download the part advertised by Email/get, as an external mail client would. */
export async function downloadPart(
  token: string,
  accountId: string,
  [part]: z.output<typeof firstPart>
) {
  const response = await worker.fetch(
    new Request(`${origin}/jmap/download/${accountId}/${part.blobId}/part`, {
      headers: { authorization: `Bearer ${token}` },
    })
  );

  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")?.split(";")[0]).toBe(part.type);
  const bytes = await response.bytes();
  expect(bytes.byteLength).toBe(part.size);

  return new TextDecoder().decode(bytes);
}
