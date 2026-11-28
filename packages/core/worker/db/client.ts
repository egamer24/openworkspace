import { drizzle } from "drizzle-orm/d1";

import { sessionDatabase } from "../lib/d1-session";
import * as schema from "./schema";

export function createDb(binding: D1Database | D1DatabaseSession) {
  return drizzle(
    "withSession" in binding ? binding : sessionDatabase(binding),
    { schema }
  );
}

export type Database = ReturnType<typeof createDb>;
