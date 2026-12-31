import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { query } from "./pool.js";

const __dir = dirname(fileURLToPath(import.meta.url));

// Idempotent column additions and data moves the running code depends on,
// applied on every start so a deployment that skipped `npm run db:migrate`
// still serves its lists instead of failing with "column does not exist".
export async function ensureSchema() {
  for (const file of ["entrySource.sql", "vargStudentsLeader.sql", "statePhone.sql"]) {
    await query(readFileSync(resolve(__dir, file), "utf-8"));
  }
}
