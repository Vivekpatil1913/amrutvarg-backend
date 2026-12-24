import { Router } from "express";
import { z } from "zod";
import { query, queryOne, transaction } from "../../db/pool.js";
import { requireStaff } from "../../middleware/auth.js";
import { uploadStudentSheet } from "../../middleware/upload.js";
import { asyncHandler, notFound, success, validation } from "../../lib/errors.js";
import { assertInScope } from "../../lib/scope.js";
import { audit } from "../../lib/audit.js";
import {
  readStudentFile, checkRows, markDuplicates, summarise, publicRows, duplicateKey, sameAs,
  buildStudentWorkbook, buildStudentCsv, STUDENT_MAX_ROWS, COLUMNS,
} from "./students.sheet.js";

// A varg's students: bulk upload (Excel or CSV), download in the same format,
// and soft delete. Mounted under /admin/vargs, beside vargs.routes.js.
//
//   GET    /students/template?format=xlsx|csv   the sample template
//   POST   /students/check                      checks a file for a varg not
//                                               yet created; writes nothing
//   GET    /:id/students                        the varg's students
//   GET    /:id/students/export?format=xlsx|csv download them
//   POST   /:id/students/import                 uploads a file: saves the rows
//                                               that pass, reports the rest
//   POST   /:id/students                        saves rows checked earlier on
//                                               the Add page (JSON), re-checked
//   DELETE /:id/students/:studentId             soft delete
//
// Every write re-checks every row here; nothing the browser checked is trusted.

const router = Router();

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const issuesOf = (error) => error.issues.map((i) => ({ field: i.path.join("."), message: i.message }));
const formatOf = (req) => (req.query.format === "csv" ? "csv" : "xlsx");

async function sendSheet(res, format, basename, students, guide = false) {
  const csv = format === "csv";
  res.set("Content-Type", csv ? "text/csv; charset=utf-8" : XLSX);
  res.set("Content-Disposition", `attachment; filename="${basename}.${csv ? "csv" : "xlsx"}"`);
  res.set("Cache-Control", "no-store");
  return res.send(csv ? buildStudentCsv(students) : await buildStudentWorkbook({ students, guide }));
}

const positiveId = (value) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

// The varg, if it exists and is inside the caller's jurisdiction.
async function loadVarg(req) {
  const id = positiveId(req.params.id);
  if (!id) throw notFound("Varg");
  const varg = await queryOne(
    `SELECT id, district_id, school_name FROM vargs WHERE id = $1 AND deleted_at IS NULL`,
    [id]
  );
  if (!varg) throw notFound("Varg");
  await assertInScope(req.user, { districtId: varg.district_id });
  return varg;
}

// The date leaves the database as text: a DATE parsed into a JS Date is
// local midnight, which JSON writes in UTC — a day early in India.
// A date of birth or age not given reads as null.
const STUDENT_FIELDS = `id, sr_no, class_name, full_name, mobile, to_char(date_of_birth, 'DD-MM-YYYY') AS date_of_birth,
                        category, pramukh_name, age, source, created_at`;

const listStudents = (db, vargId) => db.query(
  `SELECT ${STUDENT_FIELDS} FROM varg_students
   WHERE varg_id = $1 AND deleted_at IS NULL ORDER BY created_at, id`,
  [vargId]
);

// The varg's live students as duplicateKey → id.
async function recordedStudents(db, vargId) {
  const rows = await db.query(
    `SELECT id, full_name, class_name, to_char(date_of_birth, 'YYYY-MM-DD') AS dob
     FROM varg_students WHERE varg_id = $1 AND deleted_at IS NULL`,
    [vargId]
  );
  return new Map(rows.map((r) => [duplicateKey(r.full_name, r.dob, r.class_name), r.id]));
}

/**
 * Saves the rows that pass, in one transaction. One upload per varg at a time,
 * so the same file sent twice at once cannot pass the duplicate check twice;
 * the unique index is the backstop.
 */
async function saveRows(req, varg, checked) {
  return transaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext('varg_students'), $1)`, [varg.id]);
    markDuplicates(checked, await recordedStudents(tx, varg.id));
    const ids = [];
    for (const r of checked) {
      if (!r.data) continue;
      const d = r.data;
      const row = await tx.queryOne(
        `INSERT INTO varg_students
           (varg_id, sr_no, class_name, full_name, mobile, date_of_birth, category, pramukh_name, age, created_by)
         VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, $9, $10)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [varg.id, d.sr_no, d.class_name, d.full_name, d.mobile, d.date_of_birth, d.category, d.pramukh_name, d.age, req.user.id]
      );
      if (row) ids.push(row.id);
      else {
        r.errors.push({ field: "full_name", message: `Already in this varg's student list (${sameAs(d)})`, kind: "duplicate" });
        r.data = null;
      }
    }
    return ids;
  });
}

async function respondSaved(req, res, varg, checked, file) {
  const ids = await saveRows(req, varg, checked);
  const summary = summarise(checked);
  await audit(req, "varg.students.upload", "varg", varg.id, {
    file, imported: ids.length, duplicates: summary.duplicates, failed: summary.failed,
  });
  return success(res, {
    file,
    imported: ids.length,
    summary,
    rows: publicRows(checked),
    students: await listStudents({ query }, varg.id),
  }, ids.length ? 201 : 200);
}

function requireFile(req) {
  if (!req.file) throw validation([{ field: "file", message: "Choose an Excel (.xlsx) or CSV (.csv) file to upload" }]);
  return req.file;
}

// ── Routes ──────────────────────────────────────────────────────────────────

router.get("/students/template", requireStaff, asyncHandler(async (req, res) =>
  sendSheet(res, formatOf(req), "amrut-varg-students-template", [], true)));

router.post("/students/check", requireStaff, uploadStudentSheet, asyncHandler(async (req, res) => {
  const file = requireFile(req);
  const checked = checkRows(await readStudentFile(file.buffer, file.originalname));
  markDuplicates(checked);
  return success(res, { file: file.originalname, summary: summarise(checked), rows: publicRows(checked) });
}));

router.get("/:id/students", requireStaff, asyncHandler(async (req, res) => {
  const varg = await loadVarg(req);
  return success(res, await listStudents({ query }, varg.id));
}));

router.get("/:id/students/export", requireStaff, asyncHandler(async (req, res) => {
  const varg = await loadVarg(req);
  const students = await listStudents({ query }, varg.id);
  await audit(req, "varg.students.export", "varg", varg.id, { format: formatOf(req), count: students.length });
  return sendSheet(res, formatOf(req), `amrut-varg-${varg.id}-students`, students);
}));

router.post("/:id/students/import", requireStaff, uploadStudentSheet, asyncHandler(async (req, res) => {
  const varg = await loadVarg(req);
  const file = requireFile(req);
  const checked = checkRows(await readStudentFile(file.buffer, file.originalname));
  return respondSaved(req, res, varg, checked, file.originalname);
}));

// Rows the Add page checked and held until the varg was created. They arrive
// as the values the check returned and go through the same rules again.
const stagedSchema = z.object({
  file: z.string().trim().max(255).optional().default(""),
  rows: z.array(z.object({
    row: z.number().int().positive().optional(),
    // null and absent are blank; a number (Sr. No.) is read as its text.
    values: z.object(Object.fromEntries(COLUMNS.map((c) => [
      c.key, z.preprocess((v) => (v == null ? "" : String(v)), z.string().max(1000)),
    ]))),
  })).min(1, "There are no students to save").max(STUDENT_MAX_ROWS, `At most ${STUDENT_MAX_ROWS} students at a time`),
});

router.post("/:id/students", requireStaff, asyncHandler(async (req, res) => {
  const varg = await loadVarg(req);
  const parsed = stagedSchema.safeParse(req.body ?? {});
  if (!parsed.success) throw validation(issuesOf(parsed.error));
  const checked = checkRows(parsed.data.rows.map((r, i) => ({ row: r.row ?? i + 2, raw: r.values })));
  return respondSaved(req, res, varg, checked, parsed.data.file);
}));

// Soft delete: the student leaves the list and the downloads but is kept, and
// can be uploaded again (the duplicate rule counts live students only).
router.delete("/:id/students/:studentId", requireStaff, asyncHandler(async (req, res) => {
  const varg = await loadVarg(req);
  const studentId = positiveId(req.params.studentId);
  if (!studentId) throw notFound("Student");
  const row = await queryOne(
    `UPDATE varg_students SET deleted_at = NOW(), deleted_by = $1, updated_at = NOW()
     WHERE id = $2 AND varg_id = $3 AND deleted_at IS NULL RETURNING id, full_name`,
    [req.user.id, studentId, varg.id]
  );
  if (!row) throw notFound("Student");
  await audit(req, "varg.student.delete", "varg", varg.id, { student: row.id, name: row.full_name });
  return success(res, { id: row.id, deleted: true });
}));

export default router;
