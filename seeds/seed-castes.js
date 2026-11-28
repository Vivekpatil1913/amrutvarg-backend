import "../src/config/loadEnv.js";
import { pool, query } from "../src/db/pool.js";
import { seedCastes, CASTES } from "../src/modules/castes/castes.seed.js";

// npm run db:seed:castes — inserts any of the official castes that are missing.
// Safe to run repeatedly: existing names (either language) are skipped.
try {
  const added = await seedCastes();
  const [{ count }] = await query(`SELECT COUNT(*) AS count FROM caste_masters`);
  console.log(`✓ Caste Master: ${added} added, ${count} total (${CASTES.length} official)`);
} catch (err) {
  console.error("Caste seed failed:", err.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
