import { Router } from "express";
import { query } from "../../db/pool.js";
import { requireStaff } from "../../middleware/auth.js";
import { asyncHandler, success, validation } from "../../lib/errors.js";
import { scopeSql } from "../../lib/scope.js";

// Amrut Varg Leaders, as the uploaded student sheets name them (the Leader
// column, stored in varg_students.pramukh_name). Mounted under /admin/vargs,
// before vargs.routes.js so "leaders" is never read as a varg id.
//
//   GET /leaders?q=&page=&limit=          the unique leaders (optionally those
//                                         whose name contains q), each with
//                                         the vargs they lead, kept separate,
//                                         and the totals for the dashboard
//   GET /leaders/students?leader=&varg_id=  the students of one leader in one
//                                         varg (leader matched exactly, case
//                                         and spacing aside)
//   GET /leaders/students?q=&page=&limit=   search: every student whose leader
//                                         name contains q, with their varg
//
// A leader is one name, case and spacing aside. Every query is confined to the
// caller's jurisdiction, so a state administrator sees every district.

const router = Router();

// Must match idx_varg_students_leader in src/db/vargStudentsLeader.sql.
const LEADER_KEY = `regexp_replace(LOWER(TRIM(vs.pramukh_name)), '\\s+', ' ', 'g')`;

export const leaderKey = (name) => String(name ?? "").normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();

const MAX_SEARCH = 100;
const escapeLike = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

function searchText(req) {
  const q = String(req.query.q ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
  if (q.length > MAX_SEARCH) throw validation([{ field: "q", message: `Search at most ${MAX_SEARCH} characters` }]);
  return q;
}

function pageOf(req, { limit: fallback = 20, max = 100 } = {}) {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(max, Math.max(1, Number.parseInt(req.query.limit, 10) || fallback));
  return { page, limit, offset: (page - 1) * limit };
}

const pagination = ({ page, limit }, total) => ({ page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) });

// The live students of live vargs inside the caller's jurisdiction.
function baseWhere(user, params) {
  return [
    "vs.deleted_at IS NULL",
    "v.deleted_at IS NULL",
    scopeSql(user, { district: "v.district_id" }, params),
  ];
}

// The same fields as students.routes.js STUDENT_FIELDS, from alias vs.
const STUDENT_FIELDS_VS = `vs.id, vs.sr_no, vs.class_name, vs.full_name, vs.mobile,
                           to_char(vs.date_of_birth, 'DD-MM-YYYY') AS date_of_birth,
                           vs.category, vs.pramukh_name, vs.age, vs.source, vs.created_at`;

const VARG_FIELDS = `v.id AS varg_id, v.school_name, v.varg_name, v.location_name,
                     v.district_mr, v.district_en, v.taluka, v.vibhag_mr, v.vibhag_en`;

router.get("/leaders", requireStaff, asyncHandler(async (req, res) => {
  const q = searchText(req);
  const pg = pageOf(req);

  // Totals over the whole jurisdiction, whatever the search.
  const tp = [];
  const tw = baseWhere(req.user, tp);
  const vp = [];
  const vargScope = scopeSql(req.user, { district: "v.district_id" }, vp);
  const [[totals], [vargTotals]] = await Promise.all([
    query(
      `SELECT COUNT(DISTINCT ${LEADER_KEY}) FILTER (WHERE TRIM(vs.pramukh_name) <> '')::int AS leaders,
              COUNT(DISTINCT vs.varg_id) FILTER (WHERE TRIM(vs.pramukh_name) <> '')::int AS vargs_with_leaders,
              COUNT(*) FILTER (WHERE TRIM(vs.pramukh_name) <> '')::int AS students_with_leaders,
              COUNT(*) FILTER (WHERE TRIM(vs.pramukh_name) = '')::int AS students_without_leader,
              COUNT(*)::int AS students
       FROM varg_students vs JOIN vargs v ON v.id = vs.varg_id
       WHERE ${tw.join(" AND ")}`,
      tp
    ),
    query(`SELECT COUNT(*)::int AS vargs FROM vargs v WHERE v.deleted_at IS NULL AND ${vargScope}`, vp),
  ]);

  // One page of leaders.
  const params = [];
  const where = [...baseWhere(req.user, params), "TRIM(vs.pramukh_name) <> ''"];
  if (q) {
    params.push(`%${escapeLike(q)}%`);
    where.push(`vs.pramukh_name ILIKE $${params.length}`);
  }
  params.push(pg.limit, pg.offset);
  const leaders = await query(
    `SELECT ${LEADER_KEY} AS key,
            (array_agg(vs.pramukh_name ORDER BY vs.created_at, vs.id))[1] AS name,
            COUNT(DISTINCT vs.varg_id)::int AS varg_count,
            COUNT(*)::int AS student_count,
            COUNT(*) OVER ()::int AS total
     FROM varg_students vs JOIN vargs v ON v.id = vs.varg_id
     WHERE ${where.join(" AND ")}
     GROUP BY 1
     ORDER BY LOWER((array_agg(vs.pramukh_name ORDER BY vs.created_at, vs.id))[1]), 1
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  // Each leader's vargs, one entry per varg: never merged.
  let byLeader = new Map();
  if (leaders.length) {
    const vparams = [];
    const vwhere = baseWhere(req.user, vparams);
    vparams.push(leaders.map((l) => l.key));
    vwhere.push(`${LEADER_KEY} = ANY($${vparams.length}::text[])`);
    const rows = await query(
      `SELECT ${LEADER_KEY} AS key, ${VARG_FIELDS}, COUNT(*)::int AS students
       FROM varg_students vs JOIN vargs v ON v.id = vs.varg_id
       WHERE ${vwhere.join(" AND ")}
       GROUP BY 1, v.id
       ORDER BY v.school_name, v.id`,
      vparams
    );
    byLeader = rows.reduce((m, { key, ...varg }) => m.set(key, [...(m.get(key) || []), varg]), new Map());
  }

  const total = leaders[0]?.total ?? 0;
  return success(res, {
    totals: { ...totals, vargs: vargTotals.vargs },
    q,
    leaders: leaders.map(({ total: _t, ...l }) => ({ ...l, vargs: byLeader.get(l.key) || [] })),
    pagination: pagination(pg, total),
  });
}));

router.get("/leaders/students", requireStaff, asyncHandler(async (req, res) => {
  const leader = leaderKey(req.query.leader);
  const q = searchText(req);
  if (!leader && !q) throw validation([{ field: "q", message: "Give a leader or a search" }]);
  if (leader.length > 200) throw validation([{ field: "leader", message: "Leader name is too long" }]);

  const params = [];
  const where = [...baseWhere(req.user, params), "TRIM(vs.pramukh_name) <> ''"];
  if (leader) {
    params.push(leader);
    where.push(`${LEADER_KEY} = $${params.length}`);
  } else {
    params.push(`%${escapeLike(q)}%`);
    where.push(`vs.pramukh_name ILIKE $${params.length}`);
  }
  if (req.query.varg_id !== undefined && req.query.varg_id !== "") {
    const vargId = Number(req.query.varg_id);
    if (!Number.isSafeInteger(vargId) || vargId < 1) throw validation([{ field: "varg_id", message: "Invalid varg" }]);
    params.push(vargId);
    where.push(`vs.varg_id = $${params.length}`);
  }

  const pg = pageOf(req, { limit: 50, max: 1000 });
  params.push(pg.limit, pg.offset);
  const rows = await query(
    `SELECT ${STUDENT_FIELDS_VS}, ${VARG_FIELDS}, COUNT(*) OVER ()::int AS total
     FROM varg_students vs JOIN vargs v ON v.id = vs.varg_id
     WHERE ${where.join(" AND ")}
     ORDER BY LOWER(vs.pramukh_name), v.school_name, v.id, vs.sr_no NULLS LAST, vs.created_at, vs.id
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  const total = rows[0]?.total ?? 0;
  return success(res, {
    students: rows.map(({ total: _t, ...s }) => s),
    pagination: pagination(pg, total),
  });
}));

export default router;
