import { Router } from "express";
import { z } from "zod";
import { query, queryOne, transaction } from "../../db/pool.js";
import { requireStaff } from "../../middleware/auth.js";
import { asyncHandler, conflict, notFound, success, validation } from "../../lib/errors.js";
import { assertInScope, scopeOf, scopeSql } from "../../lib/scope.js";
import { audit } from "../../lib/audit.js";
import { staffSchoolParticipantSchema } from "../forms/submission.schema.js";
import { withCaste, check, STUDENT_LOCK, districtsResolver } from "../submissions/submissions.routes.js";
import { studentRecord, DuplicateIndex, loadExistingStudents } from "../submissions/students.duplicates.js";
import { checkRow, duplicateKey, sameAs } from "../vargs/students.sheet.js";

// Registered Students: every school student on record, from the two places a
// student is registered, in one list with View / Update / Delete.
//
//   registration  a school-student registration (form_submissions,
//                 form_type 'participant', course SCHOOL_STUDENT): entered on
//                 the panel's Register Student form or by the Excel import of
//                 Form Submissions (is_imported)
//   varg_sheet    a row of an Amrut Varg's student sheet (varg_students),
//                 uploaded through the varg's Excel bulk import
//
// Mounted at /admin/registered-students:
//
//   GET    /?q=&source=&varg_id=&page=&limit=   the list, newest first
//   GET    /options                             vargs the caller may choose
//   GET    /:source/:id                         one student, every field
//   PUT    /:source/:id                         update (re-checked by the
//                                               rules that created the record)
//   DELETE /:source/:id                         soft delete
//
// Everything is confined to the caller's jurisdiction (a registration by its
// varg's district). A Viewer may read; its writes are refused (403) by
// viewerReadOnly before they get here. The Leader of a registration is the
// Pramukh of its varg (the in-charge on the varg's Amrut Varg Activity, else
// the varg's coordinator); a sheet row names its own Leader.

const router = Router();
router.use(requireStaff);

export const SOURCES = ["registration", "varg_sheet"];

const positiveId = (value) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};
const issuesOf = (error) => error.issues.map((i) => ({ field: i.path.join("."), message: i.message }));
const escapeLike = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

const VARG_ID_OF = `(CASE WHEN s.data->>'amrutVargId' ~ '^[0-9]{1,9}$' THEN (s.data->>'amrutVargId')::int END)`;
const ISO_DATE = `'^[0-9]{4}-[0-9]{2}-[0-9]{2}$'`;

// The varg's Pramukh: the in-charge of its first live activity record, else
// its coordinator.
const PRAMUKH_OF = (vargAlias) => `COALESCE(
  (SELECT NULLIF(TRIM(a.incharge_name), '') FROM varg_activities a
   WHERE a.varg_id = ${vargAlias}.id AND a.deleted_at IS NULL ORDER BY a.created_at, a.id LIMIT 1),
  NULLIF(TRIM(${vargAlias}.coordinator_name), ''))`;

// One row per student, both sources in the same shape. Blank optional
// fields read as null.
function unionSql(user, params) {
  const regScope = scopeSql(user, { district: "v.district_id" }, params);
  const sheetScope = scopeSql(user, { district: "v.district_id" }, params);
  return `
    SELECT 'registration' AS source, s.id, NULL::int AS sr_no, v.id AS varg_id,
           s.data->>'name' AS full_name,
           NULLIF(s.data->>'standard', '') AS class_name,
           ${PRAMUKH_OF("v")} AS leader,
           NULLIF(COALESCE(s.contact_number, s.data->>'contactNumber'), '') AS mobile,
           CASE WHEN s.data->>'dateOfBirth' ~ ${ISO_DATE}
                THEN to_char((s.data->>'dateOfBirth')::date, 'DD-MM-YYYY') END AS date_of_birth,
           CASE WHEN NULLIF(TRIM(COALESCE(s.other_caste_name, s.data->>'otherCasteName')), '') IS NOT NULL
                THEN 'इतर / Other: ' || TRIM(COALESCE(s.other_caste_name, s.data->>'otherCasteName'))
                ELSE NULLIF(concat_ws(' / ', NULLIF(s.data->>'casteNameMr', ''), NULLIF(s.data->>'casteNameEn', '')), '') END AS category,
           CASE WHEN s.data->>'age' ~ '^[0-9]{1,3}$' THEN (s.data->>'age')::int END AS age,
           CASE WHEN s.is_imported THEN 'imported' ELSE 'manual' END AS entry,
           s.submitted_at AS created_at
    FROM form_submissions s
    LEFT JOIN vargs v ON v.id = ${VARG_ID_OF}
    WHERE s.form_type = 'participant' AND s.deleted_at IS NULL
      AND s.data->>'course' = 'SCHOOL_STUDENT' AND ${regScope}
    UNION ALL
    SELECT 'varg_sheet', vs.id, vs.sr_no, vs.varg_id, vs.full_name,
           NULLIF(vs.class_name, ''), NULLIF(TRIM(vs.pramukh_name), ''), NULLIF(vs.mobile, ''),
           to_char(vs.date_of_birth, 'DD-MM-YYYY'), NULLIF(vs.category, ''), vs.age,
           'imported', vs.created_at
    FROM varg_students vs JOIN vargs v ON v.id = vs.varg_id
    WHERE vs.deleted_at IS NULL AND v.deleted_at IS NULL AND ${sheetScope}`;
}

const VARG_FIELDS = `g.school_name, g.varg_name, g.location_name, g.taluka,
                     g.district_mr, g.district_en, g.vibhag_mr, g.vibhag_en`;

const listSchema = z.object({
  q: z.string().trim().max(100).optional().default(""),
  source: z.union([z.enum(SOURCES), z.literal("")]).optional().default(""),
  varg_id: z.union([z.coerce.number().int().positive(), z.literal("")]).optional().default(""),
  page: z.coerce.number().int().min(1).max(1000000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

router.get("/", asyncHandler(async (req, res) => {
  const parsed = listSchema.safeParse(req.query);
  if (!parsed.success) throw validation(issuesOf(parsed.error));
  const { q, source, varg_id: vargId, page, limit } = parsed.data;

  const params = [];
  const union = unionSql(req.user, params);
  const where = ["TRUE"];
  if (source) { params.push(source); where.push(`u.source = $${params.length}`); }
  if (vargId) { params.push(vargId); where.push(`u.varg_id = $${params.length}`); }
  if (q) {
    params.push(`%${escapeLike(q)}%`);
    const n = params.length;
    where.push(`(u.full_name ILIKE $${n} OR u.leader ILIKE $${n} OR u.mobile ILIKE $${n} OR u.class_name ILIKE $${n}
                 OR u.category ILIKE $${n} OR g.school_name ILIKE $${n} OR g.varg_name ILIKE $${n})`);
  }
  const countParams = [...params];
  params.push(limit, (page - 1) * limit);
  const from = `FROM (${union}) u LEFT JOIN vargs g ON g.id = u.varg_id WHERE ${where.join(" AND ")}`;
  // Totals over the whole jurisdiction, whatever the filters.
  const totalsParams = [];
  const totalsUnion = unionSql(req.user, totalsParams);
  const [rows, [{ total }], [totals]] = await Promise.all([
    query(
      `SELECT u.*, ${VARG_FIELDS} ${from}
       ORDER BY u.created_at DESC, u.source, u.id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    ),
    query(`SELECT COUNT(*)::int AS total ${from}`, countParams),
    query(
      `SELECT COUNT(*)::int AS students,
              COUNT(*) FILTER (WHERE source = 'registration')::int AS registrations,
              COUNT(*) FILTER (WHERE source = 'varg_sheet')::int AS varg_sheet
       FROM (${totalsUnion}) t`,
      totalsParams
    ),
  ]);
  return success(res, {
    students: rows,
    totals,
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  });
}));

// The vargs the caller may move a student into: live, active, in scope.
router.get("/options", asyncHandler(async (req, res) => {
  const params = [];
  const vargs = await query(
    `SELECT v.id, v.school_name, v.varg_name, v.district_mr, v.district_en, v.taluka
     FROM vargs v
     WHERE v.deleted_at IS NULL AND v.is_active = TRUE AND ${scopeSql(req.user, { district: "v.district_id" }, params)}
     ORDER BY v.district_en, v.school_name, v.id`,
    params
  );
  return success(res, { vargs });
}));

// ── One student ─────────────────────────────────────────────────────────────

function parseTarget(req) {
  const { source } = req.params;
  const id = positiveId(req.params.id);
  if (!SOURCES.includes(source) || !id) throw notFound("Student");
  return { source, id };
}

async function loadRegistration(user, id) {
  const row = await queryOne(
    `SELECT s.*, v.district_id AS varg_district_id
     FROM form_submissions s LEFT JOIN vargs v ON v.id = ${VARG_ID_OF}
     WHERE s.id = $1 AND s.form_type = 'participant' AND s.deleted_at IS NULL AND s.data->>'course' = 'SCHOOL_STUDENT'`,
    [id]
  );
  if (!row) throw notFound("Student");
  // A registration outside the caller's jurisdiction reads as not found.
  if (scopeOf(user).level !== "state") {
    if (!row.varg_district_id) throw notFound("Student");
    await assertInScope(user, { districtId: row.varg_district_id }).catch(() => { throw notFound("Student"); });
  }
  return row;
}

async function loadSheetRow(user, id) {
  const row = await queryOne(
    `SELECT vs.*, v.district_id AS varg_district_id
     FROM varg_students vs JOIN vargs v ON v.id = vs.varg_id
     WHERE vs.id = $1 AND vs.deleted_at IS NULL AND v.deleted_at IS NULL`,
    [id]
  );
  if (!row) throw notFound("Student");
  await assertInScope(user, { districtId: row.varg_district_id }).catch(() => { throw notFound("Student"); });
  return row;
}

// The record as the list shows it, plus the fields the edit form needs.
async function detail(user, source, id) {
  const params = [];
  const union = unionSql(user, params);
  params.push(source, id);
  const row = await queryOne(
    `SELECT u.*, ${VARG_FIELDS} FROM (${union}) u LEFT JOIN vargs g ON g.id = u.varg_id
     WHERE u.source = $${params.length - 1} AND u.id = $${params.length}`,
    params
  );
  if (!row) throw notFound("Student");
  if (source === "registration") {
    const s = await loadRegistration(user, id);
    const d = s.data || {};
    row.parent_guardian_name = d.parentGuardianName ?? null;
    row.gender = d.gender ?? null;
    row.fields = {
      amrutVargId: row.varg_id,
      name: d.name ?? "",
      parentGuardianName: d.parentGuardianName ?? "",
      gender: d.gender ?? "",
      standard: d.standard ?? "",
      dateOfBirth: typeof d.dateOfBirth === "string" ? d.dateOfBirth : "",
      casteId: s.caste_id ?? (d.casteId === "OTHER" || s.other_caste_name ? "OTHER" : d.casteId ?? ""),
      otherCasteName: s.other_caste_name ?? d.otherCasteName ?? "",
      contactNumber: s.contact_number ?? d.contactNumber ?? "",
      age: d.age ?? "",
    };
  } else {
    const s = await loadSheetRow(user, id);
    row.fields = {
      varg_id: s.varg_id,
      sr_no: s.sr_no ?? "",
      class_name: s.class_name ?? "",
      full_name: s.full_name ?? "",
      pramukh_name: s.pramukh_name ?? "",
      mobile: s.mobile ?? "",
      date_of_birth: row.date_of_birth ?? "",
      category: s.category ?? "",
      age: s.age ?? "",
    };
  }
  return row;
}

router.get("/:source/:id", asyncHandler(async (req, res) => {
  const { source, id } = parseTarget(req);
  return success(res, await detail(req.user, source, id));
}));

// The varg a student is moved into must be live, active and in scope.
async function assertTargetVarg(user, vargId, field) {
  const varg = vargId
    ? await queryOne(`SELECT id, district_id FROM vargs WHERE id = $1 AND is_active = TRUE AND deleted_at IS NULL`, [vargId])
    : null;
  if (!varg) throw validation([{ field, message: "Choose an available Amrut Varg" }]);
  await assertInScope(user, { districtId: varg.district_id }, "You can only use your own jurisdiction's vargs");
  return varg;
}

// ── Update ──────────────────────────────────────────────────────────────────

// A registration keeps the rules of the staff Register Student form: varg,
// name, parent / guardian, gender and standard required; date of birth,
// category / caste, contact number and age optional.
const REGISTRATION_EDITABLE = [
  "amrutVargId", "name", "parentGuardianName", "gender", "standard",
  "dateOfBirth", "casteId", "otherCasteName", "contactNumber", "age",
];

async function updateRegistration(req, id) {
  const existing = await loadRegistration(req.user, id);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const edits = Object.fromEntries(REGISTRATION_EDITABLE.filter((k) => k in body).map((k) => [k, body[k]]));
  if ("amrutVargId" in edits) {
    edits.amrutVargId = edits.amrutVargId === "" || edits.amrutVargId == null ? null : Number(edits.amrutVargId);
  }
  if (typeof edits.contactNumber === "string") edits.contactNumber = edits.contactNumber.trim() || undefined;
  if (edits.contactNumber === null) edits.contactNumber = undefined;
  const old = existing.data || {};
  const merged = {
    amrutVargId: old.amrutVargId ?? null,
    name: old.name, parentGuardianName: old.parentGuardianName, gender: old.gender, standard: old.standard,
    dateOfBirth: old.dateOfBirth ?? null, casteId: existing.caste_id ?? old.casteId ?? null,
    otherCasteName: existing.other_caste_name ?? old.otherCasteName, contactNumber: old.contactNumber ?? undefined,
    age: old.age ?? null,
    ...edits,
    course: "SCHOOL_STUDENT",
    declarationAccepted: true,
  };
  const data = check(staffSchoolParticipantSchema, merged);
  await assertTargetVarg(req.user, data.amrutVargId, "amrutVargId");
  const { data: withNames, columns } = await withCaste(data);
  const next = { ...old, ...withNames };
  if (next.contactNumber === undefined) next.contactNumber = null;
  if (next.otherCasteName === undefined) delete next.otherCasteName;

  return transaction(async (tx) => {
    await tx.query(STUDENT_LOCK);
    // The same duplicate rule as a new registration, against the others.
    const varg = await tx.queryOne(`SELECT id, district_id, taluka_id, taluka, school_name FROM vargs WHERE id = $1`, [next.amrutVargId]);
    const districtIdByName = await districtsResolver(tx);
    const rec = studentRecord(next, varg, { districtIdByName });
    const others = (await loadExistingStudents(tx, [rec], { districtIdByName })).filter((r) => r.id !== id);
    const dup = new DuplicateIndex(others).find(rec);
    if (dup) throw conflict(`This student is already registered (${dup.reason}).`, "name");
    const row = await tx.queryOne(
      `UPDATE form_submissions
       SET data = $1, contact_number = $2, caste_id = $3, other_caste_name = $4, updated_at = NOW()
       WHERE id = $5 AND deleted_at IS NULL RETURNING id`,
      [JSON.stringify(next), columns.contact_number, columns.caste_id, columns.other_caste_name, id]
    );
    if (!row) throw notFound("Student");
    return { varg: next.amrutVargId, name: next.name };
  });
}

// A sheet row keeps the rules of the bulk import: Sr. No., Class, Full Name
// and Leader required; Mobile No., Date of Birth, Category and Age optional.
const SHEET_KEYS = ["sr_no", "class_name", "full_name", "pramukh_name", "mobile", "date_of_birth", "category", "age"];

async function updateSheetRow(req, id) {
  const existing = await loadSheetRow(req.user, id);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const current = {
    sr_no: existing.sr_no, class_name: existing.class_name, full_name: existing.full_name,
    pramukh_name: existing.pramukh_name, mobile: existing.mobile, category: existing.category, age: existing.age,
    date_of_birth: existing.date_of_birth
      ? (await queryOne(`SELECT to_char($1::date, 'DD-MM-YYYY') AS d`, [existing.date_of_birth])).d : "",
  };
  const raw = Object.fromEntries(SHEET_KEYS.map((k) => [k, k in body ? body[k] : current[k]]));
  const checked = checkRow({ row: 1, raw: Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v == null ? "" : String(v)])) });
  if (!checked.data) throw validation(checked.errors);
  const d = checked.data;
  const vargId = "varg_id" in body && body.varg_id !== "" && body.varg_id != null ? Number(body.varg_id) : existing.varg_id;
  if (vargId !== existing.varg_id) await assertTargetVarg(req.user, vargId, "varg_id");

  return transaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext('varg_students'), $1)`, [vargId]);
    const others = await tx.query(
      `SELECT id, full_name, class_name, to_char(date_of_birth, 'YYYY-MM-DD') AS dob
       FROM varg_students WHERE varg_id = $1 AND deleted_at IS NULL AND id <> $2`,
      [vargId, id]
    );
    const key = duplicateKey(d.full_name, d.date_of_birth, d.class_name);
    if (others.some((o) => duplicateKey(o.full_name, o.dob, o.class_name) === key)) {
      throw conflict(`Already in this varg's student list (${sameAs(d)})`, "full_name");
    }
    try {
      const row = await tx.queryOne(
        `UPDATE varg_students
         SET varg_id = $1, sr_no = $2, class_name = $3, full_name = $4, mobile = $5, date_of_birth = $6::date,
             category = $7, pramukh_name = $8, age = $9, updated_at = NOW()
         WHERE id = $10 AND deleted_at IS NULL RETURNING id`,
        [vargId, d.sr_no, d.class_name, d.full_name, d.mobile, d.date_of_birth, d.category, d.pramukh_name, d.age, id]
      );
      if (!row) throw notFound("Student");
    } catch (err) {
      if (err.code === "23505") throw conflict(`Already in this varg's student list (${sameAs(d)})`, "full_name");
      throw err;
    }
    return { varg: vargId, name: d.full_name };
  });
}

router.put("/:source/:id", asyncHandler(async (req, res) => {
  const { source, id } = parseTarget(req);
  const done = source === "registration" ? await updateRegistration(req, id) : await updateSheetRow(req, id);
  await audit(req, "student.update", source === "registration" ? "submission" : "varg_student", id, { source, ...done });
  return success(res, await detail(req.user, source, id));
}));

// ── Delete ──────────────────────────────────────────────────────────────────
// Soft delete, as everywhere else: the record leaves the lists but is kept.

router.delete("/:source/:id", asyncHandler(async (req, res) => {
  const { source, id } = parseTarget(req);
  let row;
  if (source === "registration") {
    await loadRegistration(req.user, id);
    row = await queryOne(
      `UPDATE form_submissions SET deleted_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND deleted_at IS NULL RETURNING id, data->>'name' AS name`,
      [id]
    );
  } else {
    await loadSheetRow(req.user, id);
    row = await queryOne(
      `UPDATE varg_students SET deleted_at = NOW(), deleted_by = $1, updated_at = NOW()
       WHERE id = $2 AND deleted_at IS NULL RETURNING id, full_name AS name, varg_id`,
      [req.user.id, id]
    );
  }
  if (!row) throw notFound("Student");
  await audit(req, "student.delete", source === "registration" ? "submission" : "varg_student", id, { source, name: row.name });
  return success(res, { source, id, deleted: true });
}));

export default router;
