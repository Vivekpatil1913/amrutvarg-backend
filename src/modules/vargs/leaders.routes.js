import { Router } from "express";
import { query } from "../../db/pool.js";
import { requireStaff } from "../../middleware/auth.js";
import { asyncHandler, success, validation } from "../../lib/errors.js";
import { scopeSql } from "../../lib/scope.js";
import { nameMatches } from "../../lib/translit.js";

// Amrut Varg Leaders. "Pramukh" (प्रमुख) is the Marathi for Leader, and a
// leader is recorded in two places:
//
//   students   the Leader column of an uploaded student sheet
//              (varg_students.pramukh_name), one entry per student
//   activity   the in-charge ("PRAMUKH (IN-CHARGE)") of an Amrut Varg Activity
//              record (varg_activities.incharge_name), with the headcount the
//              school reported and the varg listing the record published
//
// A leader is one name, case and spacing aside, so the same person named in
// both places is one leader. The Pramukh of an activity is in charge of the
// whole varg the activity published, so under them that varg lists all of its
// students, whoever the sheet's Leader column names; a Leader named only on
// the sheet has the students whose Leader column names them. Their vargs are never merged: each varg is its
// own entry under the leader, joining that leader's students in it with the
// activity records for it. Mounted under /admin/vargs, before vargs.routes.js
// so "leaders" is never read as a varg id.
//
//   GET /leaders?q=&page=&limit=          the unique leaders (optionally those
//                                         whose name matches q), each with
//                                         their vargs, and the totals
//   GET /leaders/students?leader=&varg_id=  one leader's students in one varg
//                                         (leader matched exactly, case and
//                                         spacing aside), with the activity
//                                         records of that leader for the varg
//   GET /leaders/students?q=&page=&limit=   search: every student whose leader
//                                         name matches q, with their varg
//
// Searching matches part of a name in either script: "atharva" or "joshi"
// finds अथर्व जोशी and "राजेश" finds Rajesh Patil (lib/translit.js). Every
// query is confined to the caller's jurisdiction.

const router = Router();

// Must match idx_varg_students_leader in src/db/vargStudentsLeader.sql.
const LEADER_KEY = `regexp_replace(LOWER(TRIM(vs.pramukh_name)), '\\s+', ' ', 'g')`;

export const leaderKey = (name) => String(name ?? "").normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();

const MAX_SEARCH = 100;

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

// The activity records naming an in-charge, inside the caller's jurisdiction.
// varg_id is kept only while the listing it published is live.
const ACTIVITY_KEY = `regexp_replace(LOWER(TRIM(a.incharge_name)), '\\s+', ' ', 'g')`;
const ACTIVITY_FIELDS = `a.id, a.incharge_name AS name, ${ACTIVITY_KEY} AS key,
       CASE WHEN v.id IS NOT NULL THEN a.varg_id END AS varg_id,
       a.institution_name, a.participant_count, a.frequency, a.is_active, a.taluka,
       d.name_mr AS district_mr, d.name_en AS district_en, vb.name_mr AS vibhag_mr, vb.name_en AS vibhag_en,
       a.created_at`;
const ACTIVITY_FROM = `varg_activities a
       LEFT JOIN vargs v ON v.id = a.varg_id AND v.deleted_at IS NULL
       LEFT JOIN districts d ON d.id = a.district_id
       LEFT JOIN vibhags vb ON vb.id = a.division_id`;

function activityWhere(user, params) {
  return [
    "a.deleted_at IS NULL",
    "TRIM(a.incharge_name) <> ''",
    scopeSql(user, { district: "a.district_id", division: "a.division_id" }, params),
  ];
}

const activitySummary = (a) => ({
  id: a.id, institution_name: a.institution_name, participant_count: a.participant_count,
  frequency: a.frequency, is_active: a.is_active,
});

// Every leader in the caller's jurisdiction, from both sources. Few enough
// (one row per leader and varg, one per activity record) to gather in full,
// so the search can match across scripts, which SQL cannot.
async function gatherLeaders(user) {
  const sp = [];
  const sw = [...baseWhere(user, sp), "TRIM(vs.pramukh_name) <> ''"];
  const ap = [];
  const aw = activityWhere(user, ap);
  const tp = [];
  const tw = baseWhere(user, tp);
  const [studentRows, activityRows, vargTotalRows] = await Promise.all([
    query(
      `SELECT ${LEADER_KEY} AS key, (array_agg(vs.pramukh_name ORDER BY vs.created_at, vs.id))[1] AS name,
              vs.varg_id, COUNT(*)::int AS students, MIN(vs.created_at) AS first_at
       FROM varg_students vs JOIN vargs v ON v.id = vs.varg_id
       WHERE ${sw.join(" AND ")}
       GROUP BY 1, vs.varg_id`,
      sp
    ),
    query(`SELECT ${ACTIVITY_FIELDS} FROM ${ACTIVITY_FROM} WHERE ${aw.join(" AND ")} ORDER BY a.created_at, a.id`, ap),
    // Every student of each varg, blank Leader included, for its Pramukh.
    query(
      `SELECT vs.varg_id, COUNT(*)::int AS students
       FROM varg_students vs JOIN vargs v ON v.id = vs.varg_id
       WHERE ${tw.join(" AND ")}
       GROUP BY vs.varg_id`,
      tp
    ),
  ]);
  const vargStudents = new Map(vargTotalRows.map((r) => [r.varg_id, r.students]));

  const vargIds = [...new Set([...studentRows, ...activityRows].map((r) => r.varg_id).filter(Boolean))];
  const vargs = new Map(
    vargIds.length
      ? (await query(`SELECT ${VARG_FIELDS} FROM vargs v WHERE v.id = ANY($1::int[])`, [vargIds])).map((v) => [v.varg_id, v])
      : []
  );

  const leaders = new Map();
  const leaderOf = (key, name, at) => {
    let l = leaders.get(key);
    if (!l) {
      l = { key, name, names: new Set(), sources: new Set(), first_at: at, entries: new Map() };
      leaders.set(key, l);
    }
    if (at < l.first_at) { l.first_at = at; l.name = name; }
    l.names.add(name);
    return l;
  };
  const entryOf = (l, entryKey, base) => {
    let e = l.entries.get(entryKey);
    if (!e) {
      e = { ...base, named: 0, pramukh: false, participants: 0, activities: [], sources: new Set() };
      l.entries.set(entryKey, e);
    }
    return e;
  };

  for (const r of studentRows) {
    const l = leaderOf(r.key, r.name, r.first_at);
    l.sources.add("students");
    const e = entryOf(l, `v${r.varg_id}`, vargs.get(r.varg_id) || { varg_id: r.varg_id });
    e.named += r.students;
    e.sources.add("students");
  }
  for (const a of activityRows) {
    const l = leaderOf(a.key, a.name, a.created_at);
    l.sources.add("activity");
    // An activity whose listing is gone stays a varg of its own, by its school.
    const e = a.varg_id
      ? entryOf(l, `v${a.varg_id}`, vargs.get(a.varg_id))
      : entryOf(l, `a${a.id}`, {
          varg_id: null, school_name: a.institution_name, varg_name: "", location_name: "",
          district_mr: a.district_mr, district_en: a.district_en, taluka: a.taluka,
          vibhag_mr: a.vibhag_mr, vibhag_en: a.vibhag_en,
        });
    e.participants += a.participant_count;
    if (a.varg_id) e.pramukh = true;
    e.activities.push(activitySummary(a));
    e.sources.add("activity");
  }

  return [...leaders.values()].map((l) => {
    const vargList = [...l.entries.entries()]
      .map(([entryKey, e]) => {
        // Uploaded records: all of the varg's for its Pramukh, else those
        // naming this Leader.
        const recorded = e.pramukh ? Math.max(e.named, vargStudents.get(e.varg_id) || 0) : e.named;
        return {
          ...e,
          key: entryKey,
          sources: [...e.sources],
          recorded,
          // Students: the uploaded records where there are any, else the
          // headcount the activity record reported.
          students: recorded || e.participants,
        };
      })
      .sort((x, y) => String(x.school_name ?? "").localeCompare(String(y.school_name ?? "")) || (x.varg_id ?? 0) - (y.varg_id ?? 0));
    return {
      key: l.key,
      name: l.name,
      names: [...l.names],
      sources: [...l.sources],
      varg_count: vargList.length,
      student_count: vargList.reduce((n, e) => n + e.recorded, 0),
      participants: vargList.reduce((n, e) => n + e.participants, 0),
      students: vargList.reduce((n, e) => n + e.students, 0),
      vargs: vargList,
    };
  });
}

// The headline numbers. A varg is counted once however many leaders it has,
// and so are its students: the uploaded records with a leader where there are
// any, else the headcount its activity records reported.
function leaderTotals(leaders) {
  const vargs = new Map();
  for (const l of leaders) {
    for (const e of l.vargs) {
      const v = vargs.get(e.key) || { named: 0, all: 0, activities: new Map() };
      // Each student names one Leader, so the named counts add up without
      // overlap; a Pramukh entry already holds the whole varg.
      v.named += e.named;
      if (e.pramukh) v.all = Math.max(v.all, e.recorded);
      for (const a of e.activities) v.activities.set(a.id, a.participant_count);
      vargs.set(e.key, v);
    }
  }
  let recorded = 0;
  let reported = 0;
  for (const v of vargs.values()) {
    v.recorded = Math.max(v.named, v.all);
    recorded += v.recorded;
    if (!v.recorded) for (const n of v.activities.values()) reported += n;
  }
  return {
    leaders: leaders.length,
    leaders_from_students: leaders.filter((l) => l.sources.includes("students")).length,
    leaders_from_activities: leaders.filter((l) => l.sources.includes("activity")).length,
    vargs_with_leaders: vargs.size,
    students_with_leaders: recorded,
    students_reported: reported,
    students_combined: recorded + reported,
  };
}

router.get("/leaders", requireStaff, asyncHandler(async (req, res) => {
  const q = searchText(req);
  const pg = pageOf(req);

  const tp = [];
  const tw = baseWhere(req.user, tp);
  const vp = [];
  const vargScope = scopeSql(req.user, { district: "v.district_id" }, vp);
  const [all, [studentTotals], [vargTotals]] = await Promise.all([
    gatherLeaders(req.user),
    query(
      `SELECT COUNT(*) FILTER (WHERE TRIM(vs.pramukh_name) = '')::int AS students_without_leader,
              COUNT(*)::int AS students
       FROM varg_students vs JOIN vargs v ON v.id = vs.varg_id
       WHERE ${tw.join(" AND ")}`,
      tp
    ),
    query(`SELECT COUNT(*)::int AS vargs FROM vargs v WHERE v.deleted_at IS NULL AND ${vargScope}`, vp),
  ]);

  // Totals over the whole jurisdiction, whatever the search.
  const totals = { ...leaderTotals(all), ...studentTotals, vargs: vargTotals.vargs };

  const matching = (q ? all.filter((l) => l.names.some((n) => nameMatches(n, q))) : all)
    .sort((x, y) => x.name.toLowerCase().localeCompare(y.name.toLowerCase()) || x.key.localeCompare(y.key));
  const page = matching.slice(pg.offset, pg.offset + pg.limit);

  return success(res, {
    totals,
    q,
    leaders: page,
    pagination: pagination(pg, matching.length),
  });
}));

router.get("/leaders/students", requireStaff, asyncHandler(async (req, res) => {
  const leader = leaderKey(req.query.leader);
  const q = searchText(req);
  if (!leader && !q) throw validation([{ field: "q", message: "Give a leader or a search" }]);
  if (leader.length > 200) throw validation([{ field: "leader", message: "Leader name is too long" }]);

  let vargId = null;
  if (req.query.varg_id !== undefined && req.query.varg_id !== "") {
    vargId = Number(req.query.varg_id);
    if (!Number.isSafeInteger(vargId) || vargId < 1) throw validation([{ field: "varg_id", message: "Invalid varg" }]);
  }

  // The leader's students: those whose Leader column names them, and every
  // student of a varg whose activity names them as Pramukh. Optional fields
  // (mobile, date of birth, category, age) play no part in the match.
  let leaderKeys;
  let pramukhVargs;
  if (leader) {
    leaderKeys = [leader];
    const pp = [leader];
    pramukhVargs = (await query(
      `SELECT DISTINCT a.varg_id FROM ${ACTIVITY_FROM}
       WHERE v.id IS NOT NULL AND ${ACTIVITY_KEY} = $1 AND ${activityWhere(req.user, pp).join(" AND ")}`,
      pp
    )).map((row) => row.varg_id);
  } else {
    // The leaders and Pramukhs whose name matches, in either script.
    const lp = [];
    const ap = [];
    const [names, pramukhs] = await Promise.all([
      query(
        `SELECT DISTINCT ${LEADER_KEY} AS key, vs.pramukh_name AS name
         FROM varg_students vs JOIN vargs v ON v.id = vs.varg_id
         WHERE ${[...baseWhere(req.user, lp), "TRIM(vs.pramukh_name) <> ''"].join(" AND ")}`,
        lp
      ),
      query(
        `SELECT DISTINCT a.varg_id, a.incharge_name AS name FROM ${ACTIVITY_FROM}
         WHERE v.id IS NOT NULL AND ${activityWhere(req.user, ap).join(" AND ")}`,
        ap
      ),
    ]);
    leaderKeys = [...new Set(names.filter((n) => nameMatches(n.name, q)).map((n) => n.key))];
    pramukhVargs = [...new Set(pramukhs.filter((p) => nameMatches(p.name, q)).map((p) => p.varg_id))];
  }

  const params = [];
  const where = baseWhere(req.user, params);
  params.push(leaderKeys);
  const byName = `(TRIM(vs.pramukh_name) <> '' AND ${LEADER_KEY} = ANY($${params.length}::text[]))`;
  params.push(pramukhVargs);
  where.push(`(${byName} OR vs.varg_id = ANY($${params.length}::int[]))`);
  if (vargId) {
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

  // One leader in one varg: also the varg itself and that leader's activity
  // records for it, so a varg known only from an activity still has a page.
  let varg;
  let activities;
  if (leader && vargId) {
    const vp = [vargId];
    const ap = [vargId, leader];
    [[varg], activities] = await Promise.all([
      query(
        `SELECT ${VARG_FIELDS} FROM vargs v
         WHERE v.id = $1 AND v.deleted_at IS NULL AND ${scopeSql(req.user, { district: "v.district_id" }, vp)}`,
        vp
      ),
      query(
        `SELECT ${ACTIVITY_FIELDS} FROM ${ACTIVITY_FROM}
         WHERE a.varg_id = $1 AND ${ACTIVITY_KEY} = $2 AND ${activityWhere(req.user, ap).join(" AND ")}
         ORDER BY a.created_at, a.id`,
        ap
      ),
    ]);
    activities = activities.map(({ key: _k, ...a }) => a);
  }

  return success(res, {
    students: rows.map(({ total: _t, ...s }) => s),
    ...(leader && vargId ? { varg: varg ?? null, activities, pramukh: pramukhVargs.includes(vargId) } : {}),
    pagination: pagination(pg, total),
  });
}));

export default router;
