import { query, queryOne } from "../../db/pool.js";
import { forbidden, notFound, validation } from "../../lib/errors.js";
import { scopeOf } from "../../lib/scope.js";
import {
  STATUS_GROUPS, STATUS_NOTE, METRICS, IST, blank, levelOf, addApplication, sumInto, buildMonthly,
} from "./analytics.report.js";

// Dashboard analytics: the queries. What each figure counts, and how the
// filters apply, is set out at the top of analytics.report.js.

const GROUP_SQL = `CASE s.status WHEN 'actioned' THEN 'approved' WHEN 'archived' THEN 'rejected' ELSE 'pending' END`;

// ── Where the caller is looking ────────────────────────────────────────────
//
// Turns the requested division / district / varg into the place to report on,
// held to the caller's jurisdiction. A varg fixes its district, and a district
// its division, so the three can never disagree.

export async function resolvePlace(user, f) {
  const scope = scopeOf(user);
  const place = { scope: scope.level, vibhag: null, district: null, varg: null, districtIds: null };
  if (scope.level === "none") return { ...place, districtIds: [] };

  let vibhagId = f.vibhagId;
  let districtId = f.districtId;

  if (f.vargId) {
    const varg = await queryOne(
      `SELECT v.id, v.district_id, v.school_name, v.varg_name, v.location_name, v.coordinator_name,
              v.is_active, v.status
       FROM vargs v WHERE v.id = $1 AND v.deleted_at IS NULL`,
      [f.vargId]
    );
    if (!varg || !varg.district_id) throw notFound("Varg");
    if (districtId && districtId !== varg.district_id) {
      throw validation([{ field: "varg_id", message: "That varg is not in the chosen district" }]);
    }
    districtId = varg.district_id;
    place.varg = varg;
  }

  if (scope.level === "district") {
    if (districtId && districtId !== scope.districtId) throw forbidden("That district is outside your jurisdiction");
    districtId = scope.districtId;
  }

  if (districtId) {
    const district = await queryOne(
      `SELECT id, vibhag_id, name_mr, name_en FROM districts WHERE id = $1 AND deleted_at IS NULL`,
      [districtId]
    );
    if (!district) throw notFound("District");
    if (vibhagId && vibhagId !== district.vibhag_id) {
      throw validation([{ field: "district_id", message: "That district is not in the chosen division" }]);
    }
    vibhagId = district.vibhag_id;
    place.district = district;
  }

  if (scope.level === "division") {
    if (vibhagId && vibhagId !== scope.vibhagId) throw forbidden("That division is outside your jurisdiction");
    vibhagId = scope.vibhagId;
  }

  if (vibhagId) {
    const vibhag = await queryOne(`SELECT id, name_mr, name_en FROM vibhags WHERE id = $1 AND deleted_at IS NULL`, [vibhagId]);
    if (!vibhag) throw notFound("Division");
    place.vibhag = vibhag;
  }

  if (place.district) place.districtIds = [place.district.id];
  else if (place.vibhag) {
    const rows = await query(`SELECT id FROM districts WHERE vibhag_id = $1 AND deleted_at IS NULL`, [place.vibhag.id]);
    place.districtIds = rows.map((r) => r.id);
  }
  return place;
}

// What the breakdown rows are: divisions, the districts of one division, or
// the vargs of one district.
// ── SQL fragments ──────────────────────────────────────────────────────────

function dateRange(expr, f, params) {
  const parts = [];
  if (f.from) { params.push(f.from); parts.push(`(${expr} AT TIME ZONE '${IST}')::date >= $${params.length}::date`); }
  if (f.to) { params.push(f.to); parts.push(`(${expr} AT TIME ZONE '${IST}')::date <= $${params.length}::date`); }
  return parts;
}

function inPlace(place, { district, varg }, params) {
  const parts = [];
  if (place.districtIds) { params.push(place.districtIds); parts.push(`${district} = ANY($${params.length})`); }
  if (place.varg) { params.push(place.varg.id); parts.push(`${varg} = $${params.length}`); }
  return parts;
}

const whereOf = (parts) => (parts.length ? `WHERE ${parts.join(" AND ")}` : "");

// Website registrations, each placed in a district: through the varg a student
// registered for, or else through the district name the form carries (current
// or former name). Same placement as the jurisdiction overview.
function applicationsCte(place, f, params) {
  const inner = ["s.deleted_at IS NULL", ...dateRange("s.submitted_at", f, params)];
  if (f.status) { params.push(STATUS_GROUPS[f.status].statuses); inner.push(`s.status = ANY($${params.length})`); }
  const outer = inPlace(place, { district: "district_id", varg: "varg_id" }, params);
  return `WITH placed AS (
      SELECT s.form_type, s.submitted_at, ${GROUP_SQL} AS status_group, COALESCE(s.is_imported, FALSE) AS imported,
             COALESCE(v.district_id, nd.id) AS district_id, v.id AS varg_id
      FROM form_submissions s
      LEFT JOIN vargs v
        ON v.id = CASE WHEN s.data->>'amrutVargId' ~ '^[0-9]{1,9}$' THEN (s.data->>'amrutVargId')::int END
      LEFT JOIN LATERAL (
        SELECT d.id FROM districts d
        WHERE v.district_id IS NULL AND d.deleted_at IS NULL
          AND TRIM(COALESCE(s.data->>'district', '')) <> ''
          AND (LOWER(d.name_mr) = LOWER(TRIM(s.data->>'district'))
               OR LOWER(NULLIF(d.name_en, '')) = LOWER(TRIM(s.data->>'district'))
               OR TRIM(s.data->>'district') = ANY(d.former_names))
        LIMIT 1
      ) nd ON TRUE
      WHERE ${inner.join(" AND ")}
    ),
    apps AS (SELECT * FROM placed ${whereOf(outer)})`;
}

async function applicationCounts(place, f) {
  const params = [];
  const cte = applicationsCte(place, f, params);
  return query(
    `${cte}
     SELECT district_id, varg_id, form_type, status_group, imported, COUNT(*)::int AS n
     FROM apps GROUP BY 1, 2, 3, 4, 5`,
    params
  );
}

async function monthlyCounts(place, f) {
  const params = [];
  const cte = applicationsCte(place, f, params);
  return query(
    `${cte}
     SELECT TO_CHAR(date_trunc('month', submitted_at AT TIME ZONE '${IST}'), 'YYYY-MM') AS month,
            form_type, status_group, COUNT(*)::int AS n
     FROM apps GROUP BY 1, 2, 3 ORDER BY 1`,
    params
  );
}

async function vargRows(place, f, level) {
  const params = [];
  const range = dateRange("v.created_at", f, params);
  const inRange = range.length ? range.join(" AND ") : "TRUE";
  const where = ["v.deleted_at IS NULL", ...inPlace(place, { district: "v.district_id", varg: "v.id" }, params)];
  if (level === "varg") {
    // Every varg of the district, with whether it falls in the date range:
    // one outside it still gets a row if it has registrations inside it.
    return query(
      `SELECT v.id, v.district_id, v.school_name, v.varg_name, v.location_name, v.coordinator_name,
              v.is_active, v.status, (${inRange}) AS in_range
       FROM vargs v WHERE ${where.join(" AND ")}
       ORDER BY v.school_name, v.id`,
      params
    );
  }
  return query(
    `SELECT v.district_id,
            COUNT(*) FILTER (WHERE ${inRange})::int AS vargs,
            COUNT(*) FILTER (WHERE ${inRange} AND v.is_active AND v.status = 'PUBLISHED')::int AS active_vargs
     FROM vargs v WHERE ${where.join(" AND ")}
     GROUP BY v.district_id`,
    params
  );
}

async function rosterCounts(place, f) {
  // Roster students have no application status.
  if (f.status) return [];
  const params = [];
  const where = [
    "vs.deleted_at IS NULL",
    ...dateRange("vs.created_at", f, params),
    ...inPlace(place, { district: "v.district_id", varg: "vs.varg_id" }, params),
  ];
  return query(
    `SELECT v.district_id, vs.varg_id, COUNT(*)::int AS n
     FROM varg_students vs JOIN vargs v ON v.id = vs.varg_id AND v.deleted_at IS NULL
     WHERE ${where.join(" AND ")}
     GROUP BY 1, 2`,
    params
  );
}

async function activityCounts(place, f) {
  const params = [];
  const where = [
    "a.deleted_at IS NULL",
    ...dateRange("a.created_at", f, params),
    ...inPlace(place, { district: "a.district_id", varg: "a.varg_id" }, params),
  ];
  return query(
    `SELECT a.district_id, a.varg_id,
            COUNT(*) FILTER (WHERE jsonb_array_length(a.photos) > 0)::int AS completed,
            COUNT(*) FILTER (WHERE jsonb_array_length(a.photos) = 0)::int AS awaiting
     FROM varg_activities a WHERE ${where.join(" AND ")}
     GROUP BY 1, 2`,
    params
  );
}

// ── The report ─────────────────────────────────────────────────────────────

const nameOf = (row) => ({ id: row.id, name_mr: row.name_mr, name_en: row.name_en || "" });

export async function loadAnalytics(user, f) {
  const place = await resolvePlace(user, f);
  const level = levelOf(place);

  const [vibhags, districts] = await Promise.all([
    query(`SELECT id, name_mr, name_en FROM vibhags WHERE deleted_at IS NULL ORDER BY display_order, name_mr`),
    query(`SELECT id, vibhag_id, name_mr, name_en FROM districts WHERE deleted_at IS NULL ORDER BY display_order, name_mr`),
  ]);

  const nothing = place.districtIds !== null && place.districtIds.length === 0;
  const [apps, monthly, vargs, roster, activities] = nothing
    ? [[], [], [], [], []]
    : await Promise.all([
      applicationCounts(place, f),
      monthlyCounts(place, f),
      vargRows(place, f, level),
      rosterCounts(place, f),
      activityCounts(place, f),
    ]);

  // Per district; `null` collects what cannot be placed in one.
  const perDistrict = new Map();
  const bucket = (id) => {
    const key = id ?? null;
    if (!perDistrict.has(key)) perDistrict.set(key, blank());
    return perDistrict.get(key);
  };

  // Per varg, in the varg view only.
  const listed = new Map();
  const unlinked = blank();
  if (level === "varg") {
    for (const v of vargs) {
      listed.set(v.id, { ...v, counts: blank() });
      if (v.in_range) {
        bucket(v.district_id).vargs += 1;
        listed.get(v.id).counts.vargs = 1;
        if (v.is_active && v.status === "PUBLISHED") {
          bucket(v.district_id).active_vargs += 1;
          listed.get(v.id).counts.active_vargs = 1;
        }
      }
    }
  } else {
    for (const v of vargs) {
      const b = bucket(v.district_id);
      b.vargs += v.vargs;
      b.active_vargs += v.active_vargs;
    }
  }
  const vargTarget = (vargId) => (level === "varg" ? (listed.get(vargId)?.counts ?? unlinked) : null);

  for (const r of apps) {
    addApplication(bucket(r.district_id), r);
    const t = vargTarget(r.varg_id);
    if (t) addApplication(t, r);
  }
  for (const r of roster) {
    const n = Number(r.n) || 0;
    const b = bucket(r.district_id);
    b.students_roster += n; b.students += n;
    const t = vargTarget(r.varg_id);
    if (t) { t.students_roster += n; t.students += n; }
  }
  for (const r of activities) {
    const b = bucket(r.district_id);
    b.activities_completed += r.completed; b.activities_awaiting += r.awaiting;
    const t = vargTarget(r.varg_id);
    if (t) { t.activities_completed += r.completed; t.activities_awaiting += r.awaiting; }
  }

  const inScope = (id) => place.districtIds === null || place.districtIds.includes(id);
  const totals = blank();
  for (const [id, counts] of perDistrict) if (id === null ? place.districtIds === null : inScope(id)) sumInto(totals, counts);
  const unplaced = place.districtIds === null ? (perDistrict.get(null) ?? blank()) : null;

  let breakdown;
  if (place.scope === "none") {
    breakdown = [];
  } else if (level === "division") {
    breakdown = vibhags.map((v) => {
      const row = { ...nameOf(v), ...blank() };
      districts.filter((d) => d.vibhag_id === v.id).forEach((d) => sumInto(row, perDistrict.get(d.id) ?? blank()));
      return row;
    });
  } else if (level === "district") {
    breakdown = districts
      .filter((d) => d.vibhag_id === place.vibhag.id)
      .map((d) => ({ ...nameOf(d), vibhag_id: d.vibhag_id, ...blank(), ...(perDistrict.get(d.id) ?? {}) }));
  } else {
    // A varg outside the date range is listed only if something in it falls
    // inside the range.
    breakdown = [...listed.values()]
      .filter((v) => v.in_range || METRICS.some((k) => v.counts[k] > 0))
      .map((v) => ({
        id: v.id,
        name_mr: v.school_name,
        name_en: "",
        school_name: v.school_name,
        varg_name: v.varg_name,
        location_name: v.location_name,
        coordinator_name: v.coordinator_name,
        is_active: v.is_active && v.status === "PUBLISHED",
        status: v.status,
        ...v.counts,
      }));
  }

  // Filter choices, held to the caller's jurisdiction.
  const scope = place.scope;
  const optionVibhags = scope === "state" ? vibhags : vibhags.filter((v) => v.id === place.vibhag?.id);
  const optionDistricts = scope === "none" ? [] : districts
    .filter((d) => (place.vibhag ? d.vibhag_id === place.vibhag.id : true))
    .filter((d) => (scope === "district" ? d.id === place.district?.id : true))
    .map((d) => ({ ...nameOf(d), vibhag_id: d.vibhag_id }));
  const optionVargs = place.district
    ? await query(
      `SELECT id, school_name, varg_name, location_name FROM vargs
       WHERE deleted_at IS NULL AND district_id = $1 ORDER BY school_name, id`,
      [place.district.id]
    )
    : [];

  return {
    scope: { level: scope, role: user?.role ?? null },
    filters: {
      vibhag_id: place.vibhag?.id ?? null,
      district_id: place.district?.id ?? null,
      varg_id: place.varg?.id ?? null,
      from: f.from, to: f.to, status: f.status,
    },
    place: {
      vibhag: place.vibhag ? nameOf(place.vibhag) : null,
      district: place.district ? nameOf(place.district) : null,
      varg: place.varg
        ? { id: place.varg.id, school_name: place.varg.school_name, varg_name: place.varg.varg_name, location_name: place.varg.location_name }
        : null,
    },
    level,
    statusNote: STATUS_NOTE,
    totals,
    unplaced: unplaced && METRICS.some((k) => unplaced[k] > 0) ? unplaced : null,
    unlinked: level === "varg" && !place.varg && METRICS.some((k) => unlinked[k] > 0) ? unlinked : null,
    breakdown,
    monthly: buildMonthly(monthly, f),
    options: { vibhags: optionVibhags.map(nameOf), districts: optionDistricts, vargs: optionVargs },
  };
}
