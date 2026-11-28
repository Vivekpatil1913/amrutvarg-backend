import { Router } from "express";
import { z } from "zod";
import { query, queryOne } from "../../db/pool.js";
import { requireAdmin } from "../../middleware/auth.js";
import { asyncHandler, notFound, success, paginated, validation } from "../../lib/errors.js";
import { audit } from "../../lib/audit.js";

// Caste Master: the bilingual list behind the Student Registration form's
// "प्रवर्ग / जात" dropdown. Mounted at /public/castes (active rows only) and
// /admin/castes (full CRUD).

const router = Router();

const NAME_MAX = 120;
const name = (label) =>
  z.string({ required_error: `${label} is required`, invalid_type_error: `${label} is required` })
    .trim().min(1, `${label} is required`).max(NAME_MAX, `${label} cannot exceed ${NAME_MAX} characters`);

export const casteSchema = z.object({
  caste_name_mr: name("Caste name (Marathi)"),
  caste_name_en: name("Caste name (English)"),
  is_active: z.boolean().optional().default(true),
  display_order: z.coerce.number().int().min(0).max(100000).optional().default(0),
});
const statusSchema = z.object({ is_active: z.boolean({ required_error: "is_active is required" }) });

const idOf = (raw) => {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw notFound("Caste");
  return id;
};
const issues = (error) => error.issues.map((i) => ({ field: i.path.join("."), message: i.message }));

async function assertUnique(d, excludeId = 0) {
  const found = [];
  const mr = await queryOne(
    `SELECT id FROM caste_masters WHERE LOWER(TRIM(caste_name_mr)) = LOWER(TRIM($1)) AND id <> $2`,
    [d.caste_name_mr, excludeId]
  );
  if (mr) found.push({ field: "caste_name_mr", message: "This Marathi caste name already exists" });
  const en = await queryOne(
    `SELECT id FROM caste_masters WHERE LOWER(TRIM(caste_name_en)) = LOWER(TRIM($1)) AND id <> $2`,
    [d.caste_name_en, excludeId]
  );
  if (en) found.push({ field: "caste_name_en", message: "This English caste name already exists" });
  if (found.length) throw validation(found);
}

// ── Public ──────────────────────────────────────────────────────────────────
router.get("/public", asyncHandler(async (_req, res) => {
  const rows = await query(
    `SELECT id, caste_name_mr, caste_name_en, display_order
     FROM caste_masters WHERE is_active = TRUE
     ORDER BY display_order ASC, caste_name_en ASC`
  );
  res.set("Cache-Control", "public, max-age=120, stale-while-revalidate=300");
  return success(res, rows);
}));

// ── Admin ───────────────────────────────────────────────────────────────────
router.get("/", requireAdmin, asyncHandler(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page || "1") || 1);
  const pageSize = Math.min(200, Math.max(1, parseInt(req.query.limit || "25") || 25));
  const search = String(req.query.search || "").trim().slice(0, 100);
  const status = req.query.status || "";

  const conditions = ["TRUE"];
  const params = [];
  if (search) {
    params.push(`%${search}%`);
    conditions.push(`(caste_name_mr ILIKE $${params.length} OR caste_name_en ILIKE $${params.length})`);
  }
  if (status === "active") conditions.push("is_active = TRUE");
  if (status === "inactive") conditions.push("is_active = FALSE");
  const where = `WHERE ${conditions.join(" AND ")}`;

  const [{ count }] = await query(`SELECT COUNT(*) AS count FROM caste_masters c ${where}`, params);
  params.push(pageSize, (page - 1) * pageSize);
  const rows = await query(
    `SELECT c.*,
            (SELECT COUNT(*) FROM form_submissions s WHERE s.caste_id = c.id AND s.deleted_at IS NULL)::int AS usage_count
     FROM caste_masters c ${where}
     ORDER BY c.display_order ASC, c.caste_name_en ASC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return paginated(res, rows, parseInt(count), page, pageSize);
}));

router.get("/:id", requireAdmin, asyncHandler(async (req, res) => {
  const row = await queryOne(`SELECT * FROM caste_masters WHERE id = $1`, [idOf(req.params.id)]);
  if (!row) throw notFound("Caste");
  return success(res, row);
}));

router.post("/", requireAdmin, asyncHandler(async (req, res) => {
  const parsed = casteSchema.safeParse(req.body ?? {});
  if (!parsed.success) throw validation(issues(parsed.error));
  const d = parsed.data;
  await assertUnique(d);
  // A new caste with no explicit order goes to the end of the dropdown.
  const order = d.display_order
    || (await queryOne(`SELECT COALESCE(MAX(display_order), 0) + 1 AS n FROM caste_masters`)).n;
  const [row] = await query(
    `INSERT INTO caste_masters (caste_name_mr, caste_name_en, is_active, display_order)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [d.caste_name_mr, d.caste_name_en, d.is_active, order]
  );
  audit(req, "caste.create", "caste", row.id, { mr: row.caste_name_mr, en: row.caste_name_en });
  return success(res, row, 201);
}));

router.put("/:id", requireAdmin, asyncHandler(async (req, res) => {
  const id = idOf(req.params.id);
  const existing = await queryOne(`SELECT id FROM caste_masters WHERE id = $1`, [id]);
  if (!existing) throw notFound("Caste");
  const parsed = casteSchema.safeParse(req.body ?? {});
  if (!parsed.success) throw validation(issues(parsed.error));
  const d = parsed.data;
  await assertUnique(d, id);
  const [row] = await query(
    `UPDATE caste_masters
       SET caste_name_mr = $1, caste_name_en = $2, is_active = $3, display_order = $4, updated_at = NOW()
     WHERE id = $5 RETURNING *`,
    [d.caste_name_mr, d.caste_name_en, d.is_active, d.display_order, id]
  );
  audit(req, "caste.update", "caste", id, { mr: row.caste_name_mr, en: row.caste_name_en });
  return success(res, row);
}));

router.patch("/:id/status", requireAdmin, asyncHandler(async (req, res) => {
  const id = idOf(req.params.id);
  const parsed = statusSchema.safeParse(req.body ?? {});
  if (!parsed.success) throw validation(issues(parsed.error));
  const row = await queryOne(
    `UPDATE caste_masters SET is_active = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
    [parsed.data.is_active, id]
  );
  if (!row) throw notFound("Caste");
  audit(req, "caste.status", "caste", id, { is_active: row.is_active });
  return success(res, row);
}));

// Hard delete. Registrations that used it keep the caste's names in their
// stored data; their caste_id column is cleared by the foreign key.
router.delete("/:id", requireAdmin, asyncHandler(async (req, res) => {
  const id = idOf(req.params.id);
  const row = await queryOne(
    `DELETE FROM caste_masters WHERE id = $1 RETURNING id, caste_name_mr, caste_name_en`,
    [id]
  );
  if (!row) throw notFound("Caste");
  audit(req, "caste.delete", "caste", id, { mr: row.caste_name_mr, en: row.caste_name_en });
  return success(res, { id: row.id, deleted: true });
}));

export default router;
