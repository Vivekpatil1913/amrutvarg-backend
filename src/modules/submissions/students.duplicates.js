// Duplicate student registrations, for the Excel bulk import and for the
// single-registration endpoints (public form and staff "Register student"),
// so a duplicate cannot slip in through either door.
//
// A registration is reduced to a "student record" — normalised identity
// fields plus where the student is placed (Varg, school, taluka, district,
// taken from the Amrut Varg they registered in) — and compared with:
//
// School students (शालेय विद्यार्थी), each rule giving the reason it matched:
//   1. name + date of birth + parent/guardian, in the same Varg, the same
//      school/location, the same taluka or the same district;
//   2. name + date of birth + class/standard, in the same taluka or district;
//   3. student/guardian contact number (when given) + name, anywhere.
// College students (महाविद्यालयीन विद्यार्थी):
//   1. mobile number, anywhere;
//   2. name + date of birth, in the same Varg, taluka or district.
//
// Twins (same parent and birthday, different names) and siblings sharing a
// guardian's phone (different names) are not duplicates: every rule includes
// the student's own name.

import { norm, normaliseMobile } from "../varg-activities/activities.import.js";

export const studentType = (data) => (data?.course === "SCHOOL_STUDENT" ? "school" : "college");

// The SQL form of norm() over a JSON text field: lower-cased, trimmed, inner
// whitespace collapsed. Matches idx_submissions_participant_name.
export const SQL_NAME = `regexp_replace(LOWER(TRIM(s.data->>'name')), '\\s+', ' ', 'g')`;

/**
 * A student record from a registration's data and the Varg it is placed in.
 * `varg` is { id, district_id, taluka_id, taluka, school_name } or null.
 * `districtIdByName` resolves a typed district (a college student's home
 * district) when the Varg does not say where it is.
 */
export function studentRecord(data, varg, { id = null, row = null, districtIdByName } = {}) {
  const type = studentType(data);
  const vargDistrict = varg?.district_id ?? null;
  const typedDistrict = type === "college" && districtIdByName ? districtIdByName(data?.district) : null;
  const districtId = vargDistrict ?? typedDistrict ?? null;
  const school = norm(varg?.school_name);
  const contact = type === "school" ? normaliseMobile(data?.contactNumber ?? "") : "";
  return {
    id,
    row,
    type,
    name: norm(data?.name),
    dob: String(data?.dateOfBirth ?? "").trim(),
    parent: norm(data?.parentGuardianName),
    standard: type === "school" ? String(data?.standard ?? "").trim() : "",
    contact: /^\d{10}$/.test(contact) ? contact : "",
    mobile: type === "college" ? normaliseMobile(data?.mobile ?? "") : "",
    vargId: varg?.id ?? null,
    districtId,
    talukaId: varg?.taluka_id ?? null,
    talukaName: norm(varg?.taluka),
    schoolKey: school && districtId ? `${districtId}|${school}` : "",
  };
}

const LEVEL_TEXT = {
  varg: "in the same Varg",
  school: "in another Varg at the same School / Location",
  taluka: "in another Varg in the same Taluka",
  district: "in another Varg in the same District",
};

// The most specific place two records share, or null.
export function sharedPlace(a, b) {
  if (a.vargId && a.vargId === b.vargId) return "varg";
  if (a.schoolKey && a.schoolKey === b.schoolKey) return "school";
  if (a.talukaId && a.talukaId === b.talukaId) return "taluka";
  if (a.districtId && a.districtId === b.districtId && a.talukaName && a.talukaName === b.talukaName) return "taluka";
  if (a.districtId && a.districtId === b.districtId) return "district";
  return null;
}

// Why `rec` duplicates `other`, or null.
function reasonAgainst(rec, other) {
  if (rec.type !== other.type || !rec.name) return null;
  const sameName = rec.name === other.name;
  if (rec.type === "school") {
    if (sameName && rec.dob && rec.dob === other.dob) {
      const place = sharedPlace(rec, other);
      if (place && rec.parent && rec.parent === other.parent) {
        return `same name, date of birth and parent / guardian ${LEVEL_TEXT[place]}`;
      }
      if (place && rec.standard && rec.standard === other.standard) {
        return `same name, date of birth and class / standard ${LEVEL_TEXT[place]}`;
      }
    }
    if (sameName && rec.contact && rec.contact === other.contact) {
      return "same name and student / guardian contact number";
    }
    return null;
  }
  if (rec.mobile && rec.mobile === other.mobile) return "same mobile number";
  if (sameName && rec.dob && rec.dob === other.dob) {
    const place = sharedPlace(rec, other);
    if (place) return `same name and date of birth ${LEVEL_TEXT[place]}`;
  }
  return null;
}

/**
 * Records indexed by name and by college mobile, so a lookup reads only the
 * few records that could match. `existing` are records already saved (they
 * carry `id`); records added later come from the same upload (they carry
 * `row`).
 */
export class DuplicateIndex {
  constructor(existing = []) {
    this.byName = new Map();
    this.byMobile = new Map();
    existing.forEach((r) => this.add(r));
  }

  add(rec) {
    if (rec.name) {
      if (!this.byName.has(rec.name)) this.byName.set(rec.name, []);
      this.byName.get(rec.name).push(rec);
    }
    if (rec.mobile) {
      if (!this.byMobile.has(rec.mobile)) this.byMobile.set(rec.mobile, []);
      this.byMobile.get(rec.mobile).push(rec);
    }
  }

  // { message, reason, recordId?, row? } for the first record `rec` duplicates, or null.
  find(rec) {
    const candidates = [...(this.byName.get(rec.name) ?? []), ...(this.byMobile.get(rec.mobile) ?? [])];
    for (const other of candidates) {
      const why = reasonAgainst(rec, other);
      if (!why) continue;
      return other.id != null
        ? { recordId: other.id, reason: why, message: `Already registered (record #${other.id}): ${why}.` }
        : { row: other.row, reason: why, message: `Duplicate of row ${other.row} in this file: ${why}.` };
    }
    return null;
  }
}

/**
 * The saved student registrations that could duplicate any of `records`:
 * those with one of their names or (college) mobile numbers. `db` is the pool
 * or a transaction; `districtIdByName` as for studentRecord.
 */
export async function loadExistingStudents(db, records, { districtIdByName } = {}) {
  const names = [...new Set(records.map((r) => r.name).filter(Boolean))];
  const mobiles = [...new Set(records.map((r) => r.mobile).filter(Boolean))];
  if (!names.length && !mobiles.length) return [];
  const rows = await db.query(
    `SELECT s.id, s.data, v.id AS varg_id, v.district_id, v.taluka_id, v.taluka, v.school_name
     FROM form_submissions s
     LEFT JOIN vargs v
       ON v.id = (CASE WHEN s.data->>'amrutVargId' ~ '^[0-9]{1,9}$' THEN (s.data->>'amrutVargId')::int END)
     WHERE s.form_type = 'participant' AND s.deleted_at IS NULL
       AND (${SQL_NAME} = ANY($1::text[])
            OR (COALESCE(s.data->>'course', '') <> 'SCHOOL_STUDENT' AND s.data->>'mobile' = ANY($2::text[])))`,
    [names, mobiles]
  );
  return rows.map((r) => studentRecord(
    r.data,
    r.varg_id ? { id: r.varg_id, district_id: r.district_id, taluka_id: r.taluka_id, taluka: r.taluka, school_name: r.school_name } : null,
    { id: r.id, districtIdByName }
  ));
}

// Resolves a typed district name (either language, or a former name) to its
// id, over the districts master rows { id, name_mr, name_en, former_names }.
export function districtResolver(districts) {
  const byName = new Map();
  for (const d of districts) {
    for (const n of [d.name_mr, d.name_en, ...(d.former_names ?? [])]) {
      const k = norm(n);
      if (k && !byName.has(k)) byName.set(k, d.id);
    }
  }
  return (name) => byName.get(norm(name)) ?? null;
}
