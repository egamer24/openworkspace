import { readFileSync } from "node:fs";

import { z } from "zod";

import { parseCsv } from "../csv.ts";
import { emptyExport, person, team } from "./model.ts";

/** Each row names the groups it belongs to. Group names refer to explicit group rows. */
export function readDirectoryCsv(path: string) {
  const [header, ...rows] = parseCsv(
    readFileSync(path, "utf-8").replace(/^\uFEFF/u, "")
  );

  if (header?.join(",") !== "type,name,email,groups") {
    throw new Error("Expected CSV header: type,name,email,groups");
  }

  const result = emptyExport();
  const groups = new Map<string, ReturnType<typeof team>>();
  const members: { id: string; parents: string[] }[] = [];
  const emails = new Set<string>();

  for (const [index, row] of rows.entries()) {
    const [type, name, email = "", parents = ""] = row;

    if (row.length !== 4 || !name || !["user", "group"].includes(type ?? "")) {
      throw new Error(
        `Invalid type, name or field count on CSV row ${index + 2}`
      );
    }

    if (
      (type === "user" || email) &&
      (!z.email().safeParse(email).success || emails.has(email.toLowerCase()))
    ) {
      throw new Error(`Invalid or duplicate email on CSV row ${index + 2}`);
    }

    if (email) emails.add(email.toLowerCase());
    let id = email;

    if (type === "user") result.directory.users.push(person(email, name));
    else {
      if (groups.has(name)) throw new Error(`Duplicate CSV group: ${name}`);
      const group = team(`csv:${name}`, name, email);
      id = group.key ?? group.email;
      groups.set(name, group);
      result.directory.groups.push(group);
    }

    members.push({
      id,
      parents: parents
        .split(";")
        .map((v) => v.trim())
        .filter(Boolean),
    });
  }

  for (const { id, parents } of members) {
    for (const parent of parents) {
      const group = groups.get(parent);

      if (!group) throw new Error(`Unknown CSV group: ${parent}`);
      group.members.push(id);
    }
  }

  return result;
}
