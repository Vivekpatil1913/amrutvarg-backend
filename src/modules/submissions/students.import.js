import ExcelJS from "exceljs";
import {
  cellText, norm, normHeader, oneLine, asciiDigits, normaliseMobile, colLetter,
  readWorkbookRows, districtInScope, IMPORT_MAX_ROWS,
} from "../varg-activities/activities.import.js";
import {
  schoolImportSchema, collegeImportSchema, OTHER_CASTE, isRealDate, isPastDate,
} from "../forms/submission.schema.js";

// Excel bulk import of student registrations (विद्यार्थी नोंदणी), one sheet
// per student type: school students (शालेय विद्यार्थी) and college students
// (महाविद्यालयीन विद्यार्थी). Every row is checked by the public form's own
// schema (see submission.schema.js, schoolImportSchema / collegeImportSchema),
// after the sheet's words are turned into the form's codes: the Varg by ID or
// name, the caste by its master name, gender, date of birth, standard, course,
// blood group and languages.
//
// Pure apart from reading and writing workbooks: the route supplies the
// masters and the caller's scope, checks duplicates and does the inserts.

export const STUDENT_TYPES = ["school", "college"];
export const SHEET = { data: "Students", guide: "Instructions", lists: "Lists" };
export { IMPORT_MAX_ROWS };

const col = (key, mr, en, required, width, aliases = []) => ({ key, mr, en, required, width, aliases });

export const COLUMNS = {
  school: [
    col("varg", "ठिकाण / वर्ग", "Varg / Location ID or Name", true, 34, ["varg", "location", "amrut varg", "varg id", "ठिकाण", "वर्ग"]),
    col("name", "पूर्ण नाव", "Full Name", true, 30, ["name", "student name"]),
    col("gender", "लिंग", "Gender", true, 12),
    col("dateOfBirth", "जन्मतारीख", "Date of Birth", true, 16, ["dob", "birth date", "date of birth (dd-mm-yyyy)"]),
    col("caste", "प्रवर्ग / जात", "Caste / Category", true, 24, ["caste", "category"]),
    col("parentGuardianName", "पालक / संरक्षकाचे नाव", "Parent / Guardian Name", true, 30, ["parent", "guardian", "parent name"]),
    col("standard", "कोणती इयत्ता?", "Class / Standard", true, 14, ["class", "standard", "इयत्ता"]),
    col("contactNumber", "विद्यार्थ्याचा / पालकाचा संपर्क क्रमांक", "Student / Guardian Contact Number", false, 22,
      ["contact number", "contact", "विद्यार्थ्याचा / पालकांचा संपर्क क्रमांक"]),
  ],
  college: [
    col("varg", "ठिकाण / वर्ग", "Varg / Location ID or Name", true, 34, ["varg", "location", "amrut varg", "varg id", "ठिकाण", "वर्ग"]),
    col("name", "पूर्ण नाव", "Full Name", true, 30, ["name", "student name"]),
    col("mobile", "मोबाईल क्रमांक", "Mobile Number", true, 16, ["mobile"]),
    col("education", "शिक्षण", "Education", true, 22),
    col("gender", "लिंग", "Gender", true, 12),
    col("dateOfBirth", "जन्मतारीख", "Date of Birth", true, 16, ["dob", "birth date", "date of birth (dd-mm-yyyy)"]),
    col("caste", "प्रवर्ग / जात", "Caste / Category", true, 24, ["caste", "category"]),
    col("whatsappNumber", "व्हॉट्सॲप क्रमांक", "WhatsApp Number", true, 16, ["whatsapp"]),
    col("course", "अभ्यासक्रम", "Course", true, 22),
    col("address", "कायमचा पत्ता", "Permanent Address", true, 40, ["address"]),
    col("parentGuardianName", "पालक / संरक्षकाचे नाव", "Parent / Guardian Name", true, 30, ["parent", "guardian", "parent name"]),
    col("district", "जिल्हा", "District", true, 18),
    col("cityTaluka", "शहर / तालुका", "City / Taluka", true, 18, ["city", "taluka"]),
    col("pinCode", "पिन कोड", "Pin Code", true, 10, ["pin", "pincode"]),
    col("emergencyContactName", "आपत्कालीन संपर्क नाव", "Emergency Contact Name", true, 24),
    col("emergencyContactRelationship", "आपत्कालीन संपर्क नाते", "Emergency Contact Relation", true, 18, ["emergency contact relationship"]),
    col("emergencyContactPhone", "आपत्कालीन संपर्क दूरध्वनी क्रमांक", "Emergency Contact Phone", true, 18),
    col("bloodGroup", "रक्तगट", "Blood Group", false, 10),
    col("email", "ई-मेल आयडी", "Email ID", false, 26, ["email"]),
    col("rollNumber", "हजेरी क्रमांक / रोल नंबर", "Roll Number", false, 14, ["हजेरी क्रमांक (रोल नंबर)", "roll no"]),
    col("languagesKnown", "अवगत भाषा", "Languages Known", false, 24, ["languages"]),
    col("skills", "संगणक / डिजिटल कौशल्ये / विशेष कलागुण", "Computer / Digital Skills / Special Talents", false, 40, ["skills"]),
  ],
};

export const headerText = (c) => `${c.mr}\n${c.en}${c.required ? " *" : " (optional)"}`;

const HEADER_KEYS = Object.fromEntries(STUDENT_TYPES.map((type) => {
  const map = new Map();
  for (const c of COLUMNS[type]) {
    for (const name of [c.mr, c.en, `${c.mr} ${c.en}`, headerText(c), c.key, ...c.aliases]) {
      const k = normHeader(name);
      if (!map.has(k)) map.set(k, c.key);
    }
  }
  return [type, map];
}));
export const columnKeyFor = (type, header) => HEADER_KEYS[type].get(normHeader(header)) ?? null;

// ── Values ──────────────────────────────────────────────────────────────────

// Alphanumerics only (Devanagari kept), for matching codes typed many ways.
const squash = (s) => norm(asciiDigits(s)).replace(/[^a-z0-9ऀ-ॿ+-]/g, "");

const GENDER_NAMES = {
  MALE: ["male", "m", "boy", "पुरुष", "मुलगा", "पु"],
  FEMALE: ["female", "f", "girl", "स्त्री", "महिला", "मुलगी", "स्री"],
  OTHER: ["other", "इतर"],
};
export function parseGender(raw) {
  const s = squash(raw);
  for (const [code, names] of Object.entries(GENDER_NAMES)) {
    if (s === code.toLowerCase() || names.map(squash).includes(s)) return code;
  }
  return "";
}

const pad = (n) => String(n).padStart(2, "0");
const isoOf = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;

/**
 * A date of birth as YYYY-MM-DD, from DD-MM-YYYY (also / or . separated),
 * YYYY-MM-DD, or an Excel date serial (a date cell, or the number Excel
 * stores). Returns "" for anything else; isRealDate then rejects it.
 */
export function parseDate(raw) {
  const s = asciiDigits(raw).trim();
  if (!s) return "";
  let m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
  if (m) return isoOf(m[3], m[2], m[1]);
  m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
  if (m) return isoOf(m[1], m[2], m[3]);
  // Excel serial: days since 1899-12-30 (the 1900 system as Excel counts it).
  if (/^\d{3,6}(\.\d+)?$/.test(s)) {
    const n = Math.floor(Number(s));
    if (n < 1 || n > 2958465) return "";
    const d = new Date(Date.UTC(1899, 11, 30) + n * 86400000);
    return isoOf(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }
  return s;
}

// "5", "5th", "इयत्ता ५ वी", "Std 5" → "5".
export function parseStandard(raw) {
  const digits = asciiDigits(raw).match(/\d+/g);
  return digits?.length === 1 ? String(Number(digits[0])) : String(raw ?? "").trim();
}

const COURSE_NAMES = {
  BBA: ["bba", "b.b.a.", "बी.बी.ए.", "बी.बी.ए. (BBA)", "बीबीए"],
  BCA: ["bca", "b.c.a.", "बी.सी.ए.", "बी.सी.ए. (BCA)", "बीसीए"],
  BTECH_COSMETICS: ["b.tech (cosmetics)", "btech cosmetics", "b.tech cosmetics", "बी.टेक. (कॉस्मेटिक्स)", "बी.टेक. कॉस्मेटिक्स"],
  BSC_IT: ["bsc it", "b.sc it", "b.sc (it)", "b.sc. it", "bsc (it)", "बी.एस्सी. आयटी", "बी.एस्सी. आयटी (BSc IT)"],
};
export const COURSE_LABELS = { BBA: "BBA", BCA: "BCA", BTECH_COSMETICS: "B.Tech (Cosmetics)", BSC_IT: "BSc IT" };
export function parseCourse(raw) {
  const s = squash(raw);
  if (!s) return "";
  for (const [code, names] of Object.entries(COURSE_NAMES)) {
    if (s === squash(code) || names.map(squash).includes(s)) return code;
  }
  return String(raw).trim();
}

const BLOOD_GROUPS = ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"];
export function parseBloodGroup(raw) {
  let s = String(raw ?? "").toUpperCase().replace(/\s+/g, "");
  if (!s) return "";
  s = s.replace(/(\+VE|POSITIVE|POS|VE\+)$/, "+").replace(/(-VE|NEGATIVE|NEG|VE-)$/, "-").replace(/^0/, "O");
  return BLOOD_GROUPS.includes(s) ? s : String(raw).trim();
}

const LANGUAGE_NAMES = {
  MARATHI: ["marathi", "मराठी"],
  HINDI: ["hindi", "हिंदी", "हिन्दी"],
  ENGLISH: ["english", "इंग्रजी", "इंग्लिश"],
};
// "मराठी, हिंदी, Gujarati" → { languagesKnown: [MARATHI, HINDI, OTHER], otherLanguage: "Gujarati" }
export function parseLanguages(raw) {
  const parts = String(raw ?? "").split(/[,;/|\n]+|\s+(?:and|व|आणि)\s+/i).map(oneLine).filter(Boolean);
  const known = new Set();
  const other = [];
  for (const p of parts) {
    const code = Object.entries(LANGUAGE_NAMES).find(([c, names]) => squash(p) === squash(c) || names.includes(norm(p)))?.[0];
    if (code) known.add(code);
    else if (!["other", "इतर"].includes(norm(p))) other.push(p);
  }
  const languagesKnown = ["MARATHI", "HINDI", "ENGLISH"].filter((c) => known.has(c));
  if (other.length) languagesKnown.push("OTHER");
  return { languagesKnown, otherLanguage: other.length ? other.join(", ").slice(0, 100) : undefined };
}

// ── Masters ─────────────────────────────────────────────────────────────────

export const vargLabel = (v) => `${v.id} - ${oneLine(v.varg_name) || oneLine(v.school_name)}`;

/**
 * Lookup tables over the masters, built once per import.
 *   vargs      [{ id, varg_name, school_name, district_id, vibhag_id, taluka_id, taluka }]
 *   castes     [{ id, caste_name_mr, caste_name_en }]
 *   districts  [{ id, vibhag_id, name_mr, name_en, former_names }]
 *   talukas    [{ id, district_id, name_mr, name_en, former_names }]
 */
export function indexStudentMasters({ vargs = [], castes = [], districts = [], talukas = [] }) {
  const vargById = new Map(vargs.map((v) => [Number(v.id), v]));
  const vargsByName = new Map();
  const addName = (name, v) => {
    const k = norm(name);
    if (!k) return;
    if (!vargsByName.has(k)) vargsByName.set(k, []);
    if (!vargsByName.get(k).includes(v)) vargsByName.get(k).push(v);
  };
  for (const v of vargs) {
    addName(v.varg_name, v);
    addName(v.school_name, v);
    addName(vargLabel(v), v);
  }

  const casteByName = new Map();
  for (const c of castes) {
    for (const n of [c.caste_name_mr, c.caste_name_en]) {
      const k = norm(n);
      if (k && !casteByName.has(k)) casteByName.set(k, c);
    }
  }

  const districtByName = new Map();
  for (const d of districts) {
    for (const n of [d.name_mr, d.name_en, ...(d.former_names ?? [])]) {
      const k = norm(n);
      if (k && !districtByName.has(k)) districtByName.set(k, d);
    }
  }
  const talukasByDistrict = new Map();
  for (const t of talukas) {
    if (!talukasByDistrict.has(t.district_id)) talukasByDistrict.set(t.district_id, new Map());
    const byName = talukasByDistrict.get(t.district_id);
    for (const n of [t.name_mr, t.name_en, ...(t.former_names ?? [])]) {
      const k = norm(n);
      if (k && !byName.has(k)) byName.set(k, t);
    }
  }
  return { vargById, vargsByName, casteByName, districtByName, talukasByDistrict };
}

// The Varg a cell names: its ID ("12"), the template's "12 - Name" form, or
// its Varg / school name when exactly one Varg in reach carries it.
export function resolveVarg(text, index) {
  const t = oneLine(asciiDigits(text));
  if (!t) return { error: null, varg: null };
  const idMatch = /^#?(\d{1,9})(?:\s*[-–:|.)]\s*.*)?$/.exec(t);
  if (idMatch) {
    const varg = index.vargById.get(Number(idMatch[1]));
    return varg ? { varg } : { error: `No Amrut Varg with ID ${idMatch[1]} in your jurisdiction. Use an ID from the Lists sheet.` };
  }
  const hits = index.vargsByName.get(norm(t)) ?? [];
  if (hits.length === 1) return { varg: hits[0] };
  if (hits.length > 1) {
    return { error: `"${t}" matches ${hits.length} Vargs (IDs ${hits.slice(0, 5).map((v) => v.id).join(", ")}). Use the Varg ID instead.` };
  }
  return { error: `"${t}" is not an Amrut Varg in your jurisdiction. Use an ID or name from the Lists sheet.` };
}

// The caste a cell names: a Caste Master name (Marathi or English), or
// "इतर: <name>" / "Other - <name>" for a caste not on the list.
export function resolveCaste(text, index) {
  const t = oneLine(text);
  if (!t) return {};
  const caste = index.casteByName.get(norm(t));
  if (caste) return { casteId: caste.id };
  const other = /^(?:इतर|other)\s*[:\-–(]\s*(.+?)\)?$/i.exec(t);
  if (other && oneLine(other[1])) return { casteId: OTHER_CASTE, otherCasteName: oneLine(other[1]) };
  if (["इतर", "other"].includes(norm(t))) return { error: 'For a caste not on the list write "इतर: <caste name>" (or "Other: <caste name>").' };
  return { error: `"${t}" is not on the Caste list. Use a name from the Lists sheet, or "इतर: ${t}".` };
}

// ── Checking rows ───────────────────────────────────────────────────────────

// Schema paths that are named differently from the sheet's columns.
const FIELD_OF_PATH = {
  amrutVargId: "varg", casteId: "caste", otherCasteName: "caste",
  languagesKnown: "languagesKnown", otherLanguage: "languagesKnown",
  emergencyContactPhone: "emergencyContactPhone",
};

/**
 * Resolves and validates one row of a `type` sheet. Returns
 *   { row, values, errors, data, varg }
 * `values` is what the preview and the error report show, `errors` is
 * [{ field, message }] keyed by column, and `data` — present only when there
 * are no errors — is the registration exactly as the public form would have
 * stored it (plus the caste names, added by the route).
 */
export function checkStudentRow(type, { row, raw }, index, scope) {
  const errors = [];
  const fail = (field, message) => {
    if (!errors.some((e) => e.field === field)) errors.push({ field, message });
  };
  const text = (k) => oneLine(raw[k]);

  const { varg, error: vargError } = resolveVarg(raw.varg, index);
  if (vargError) fail("varg", vargError);
  if (varg && !districtInScope(scope, { id: varg.district_id, vibhag_id: varg.vibhag_id })) {
    fail("varg", `Varg ${varg.id} is outside your jurisdiction.`);
  }

  const caste = resolveCaste(raw.caste, index);
  if (caste.error) fail("caste", caste.error);

  const gender = parseGender(raw.gender);
  if (text("gender") && !gender) fail("gender", `"${text("gender")}" is not a gender. Use Male / Female / Other (पुरुष / स्त्री / इतर).`);

  const dateOfBirth = parseDate(raw.dateOfBirth);
  if (dateOfBirth && !isRealDate(dateOfBirth)) fail("dateOfBirth", `"${text("dateOfBirth")}" is not a valid date. Use DD-MM-YYYY, e.g. 15-08-2012.`);
  else if (dateOfBirth && !isPastDate(dateOfBirth)) fail("dateOfBirth", "Date of birth must be in the past.");
  else if (dateOfBirth && Number(dateOfBirth.slice(0, 4)) < 1900) fail("dateOfBirth", "Date of birth is too far in the past.");

  const common = {
    amrutVargId: varg ? Number(varg.id) : undefined,
    name: text("name"),
    gender: gender || text("gender"),
    dateOfBirth,
    parentGuardianName: text("parentGuardianName"),
    casteId: caste.casteId,
    otherCasteName: caste.otherCasteName,
    declarationAccepted: true,
  };

  let payload;
  let schema;
  if (type === "school") {
    const contact = normaliseMobile(raw.contactNumber);
    const standard = parseStandard(raw.standard);
    if (text("standard") && !/^(?:[1-9]|1[0-2])$/.test(standard)) {
      fail("standard", `"${text("standard")}" is not a class. Use 1 to 12.`);
    }
    payload = {
      ...common,
      course: "SCHOOL_STUDENT",
      standard,
      contactNumber: contact || null,
    };
    schema = schoolImportSchema;
  } else {
    let district = null;
    if (text("district")) {
      district = index.districtByName.get(norm(text("district"))) ?? null;
      if (!district) fail("district", `"${text("district")}" is not a district. Use a name from the Lists sheet.`);
    }
    let cityTaluka = text("cityTaluka");
    const listed = district ? index.talukasByDistrict.get(district.id)?.get(norm(cityTaluka)) : null;
    if (listed) cityTaluka = listed.name_mr;
    const langs = parseLanguages(raw.languagesKnown);
    const course = parseCourse(raw.course);
    if (text("course") && !COURSE_LABELS[course]) {
      fail("course", `"${text("course")}" is not a course. Use ${Object.values(COURSE_LABELS).join(", ")}.`);
    }
    const blood = parseBloodGroup(raw.bloodGroup);
    if (text("bloodGroup") && !BLOOD_GROUPS.includes(blood)) fail("bloodGroup", `"${text("bloodGroup")}" is not a blood group. Use ${BLOOD_GROUPS.join(", ")}.`);
    payload = {
      ...common,
      mobile: normaliseMobile(raw.mobile),
      education: text("education"),
      bloodGroup: BLOOD_GROUPS.includes(blood) ? blood : "",
      whatsappNumber: normaliseMobile(raw.whatsappNumber),
      email: text("email") || undefined,
      course,
      rollNumber: text("rollNumber") || undefined,
      address: String(raw.address ?? "").trim(),
      cityTaluka,
      district: district ? district.name_mr : text("district"),
      pinCode: asciiDigits(raw.pinCode).replace(/\s+/g, ""),
      languagesKnown: langs.languagesKnown,
      otherLanguage: langs.otherLanguage,
      skills: String(raw.skills ?? "").trim() || undefined,
      emergencyContactName: text("emergencyContactName"),
      emergencyContactRelationship: text("emergencyContactRelationship"),
      emergencyContactPhone: normaliseMobile(raw.emergencyContactPhone),
    };
    schema = collegeImportSchema;
  }

  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = String(issue.path[0] ?? "");
      const field = FIELD_OF_PATH[path] ?? path;
      // The schema's generic messages for a code field are replaced by the
      // sheet's own wording where a cell was simply left empty.
      const blank = !text(field);
      fail(field, blank ? `${columnTitle(type, field)} is required` : issue.message);
    }
  }

  const values = Object.fromEntries(COLUMNS[type].map((c) => [c.key, text(c.key)]));
  if (varg) values.varg = vargLabel(varg);
  if (dateOfBirth && isRealDate(dateOfBirth)) values.dateOfBirth = dateOfBirth.split("-").reverse().join("-");

  const order = COLUMNS[type].map((c) => c.key);
  errors.sort((a, b) => order.indexOf(a.field) - order.indexOf(b.field));
  return { row, values, errors, data: errors.length ? null : parsed.data, varg: errors.length ? null : varg };
}

export const columnTitle = (type, key) => COLUMNS[type].find((c) => c.key === key)?.en ?? key;

export const checkStudentRows = (type, rows, index, scope) => rows.map((r) => checkStudentRow(type, r, index, scope));

export const readStudentSheet = (type, buffer) =>
  readWorkbookRows(buffer, {
    columns: COLUMNS[type],
    keyFor: (h) => columnKeyFor(type, h),
    dataSheet: SHEET.data,
    skipSheets: [SHEET.guide, SHEET.lists],
  });

// ── The template ────────────────────────────────────────────────────────────

const BRAND = "FFC56026";
const REQUIRED_FILL = "FFFCE8D8";
const OPTIONAL_FILL = "FFF1F5F9";
const thin = { style: "thin", color: { argb: "FFCFD9E8" } };
const BORDER = { top: thin, left: thin, bottom: thin, right: thin };

const RULES = {
  varg: "The Amrut Varg ID (e.g. 12), the dropdown's \"12 - Name\", or the Varg / school name when it is unique. See the Lists sheet.",
  name: "The student's full name.",
  gender: "Male / Female / Other (पुरुष / स्त्री / इतर).",
  dateOfBirth: "DD-MM-YYYY (e.g. 15-08-2012) or an Excel date. Must be in the past.",
  caste: "A name from the Caste list (Marathi or English). For a caste not on the list: इतर: <caste name>.",
  parentGuardianName: "Parent or guardian's full name.",
  standard: "1 to 12 (\"5\", \"5th\" or \"इयत्ता ५ वी\").",
  contactNumber: "Optional. A 10-digit mobile number starting 6–9 when given.",
  mobile: "10-digit mobile number starting 6–9. Must not be registered already.",
  education: "Current education, e.g. \"12th pass\" or \"FY BCA\".",
  whatsappNumber: "10-digit mobile number starting 6–9.",
  course: `One of: ${Object.values(COURSE_LABELS).join(", ")}.`,
  address: "Up to 500 characters.",
  district: "A district name from the Lists sheet.",
  cityTaluka: "City or taluka name.",
  pinCode: "6 digits, not starting with 0.",
  emergencyContactName: "Full name.",
  emergencyContactRelationship: "e.g. Father, Mother, Brother.",
  emergencyContactPhone: "10-digit mobile number starting 6–9.",
  bloodGroup: `Optional. One of ${BLOOD_GROUPS.join(", ")}.`,
  email: "Optional. A valid email address.",
  rollNumber: "Optional. Up to 50 characters.",
  languagesKnown: "Optional. Comma-separated, e.g. मराठी, हिंदी, इंग्रजी.",
  skills: "Optional. Up to 2000 characters.",
};

const EXAMPLES = {
  school: {
    name: "आरव संदीप पाटील", gender: "पुरुष", dateOfBirth: "15-08-2013",
    parentGuardianName: "संदीप पाटील", standard: "6", contactNumber: "9876543210",
  },
  college: {
    name: "प्रिया सुनील जाधव", mobile: "9876543210", education: "12th pass", gender: "स्त्री",
    dateOfBirth: "02-03-2005", whatsappNumber: "9876543210", course: "BCA",
    address: "मु. पो. वाघोली, ता. हवेली, जि. पुणे", parentGuardianName: "सुनील जाधव",
    district: "पुणे", cityTaluka: "हवेली", pinCode: "412207", emergencyContactName: "सुनील जाधव",
    emergencyContactRelationship: "वडील", emergencyContactPhone: "9123456780", bloodGroup: "B+",
    email: "priya@example.com", rollNumber: "21", languagesKnown: "मराठी, हिंदी, इंग्रजी",
    skills: "MS Office, चित्रकला",
  },
};

/**
 * The import template for a student type: the data sheet with dropdowns over
 * the Vargs in the caller's jurisdiction and the caste master, the lists, and
 * the instructions. Resolves to an .xlsx Buffer.
 */
export async function buildStudentTemplate(type, { vargs = [], castes = [], districts = [] }) {
  const columns = COLUMNS[type];
  const wb = new ExcelJS.Workbook();
  wb.creator = "Amrut Varg CMS";
  wb.created = new Date();

  const ws = wb.addWorksheet(SHEET.data, { views: [{ state: "frozen", ySplit: 1 }] });
  ws.columns = columns.map((c) => ({ key: c.key, width: c.width }));
  const header = ws.getRow(1);
  columns.forEach((c, i) => {
    const cell = header.getCell(i + 1);
    cell.value = headerText(c);
    cell.font = { bold: true, color: { argb: c.required ? "FF7A2E0B" : "FF44546F" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: c.required ? REQUIRED_FILL : OPTIONAL_FILL } };
    cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
    cell.border = BORDER;
    cell.note = `${c.required ? "Required" : "Optional"}. ${RULES[c.key] ?? ""}`;
  });
  header.height = 48;

  const letter = (key) => colLetter(columns.findIndex((c) => c.key === key) + 1);
  const has = (key) => columns.some((c) => c.key === key);
  const span = (key) => `${letter(key)}2:${letter(key)}${IMPORT_MAX_ROWS + 1}`;
  // Numbers and dates kept as typed text keep their leading digits and their
  // DD-MM-YYYY form; the importer reads Excel dates too.
  for (const key of ["mobile", "whatsappNumber", "contactNumber", "emergencyContactPhone", "pinCode", "dateOfBirth", "standard"]) {
    if (has(key)) ws.getColumn(letter(key)).numFmt = "@";
  }

  // ── Lists sheet
  const lists = wb.addWorksheet(SHEET.lists);
  lists.columns = [
    { header: "Varg (ID - Name)", key: "varg", width: 40 }, { header: "School / Location", key: "school", width: 34 },
    { header: "Taluka", key: "taluka", width: 16 }, { header: "District", key: "district", width: 16 }, { header: "", key: "g1", width: 3 },
    { header: "Caste (मराठी)", key: "caste_mr", width: 24 }, { header: "Caste (English)", key: "caste_en", width: 24 }, { header: "", key: "g2", width: 3 },
    { header: "District (जिल्हा)", key: "dist_mr", width: 18 }, { header: "District", key: "dist_en", width: 18 }, { header: "", key: "g3", width: 3 },
    { header: "Gender", key: "gender", width: 12 }, { header: "Course", key: "course", width: 20 }, { header: "Blood group", key: "blood", width: 12 },
  ];
  const districtById = new Map(districts.map((d) => [d.id, d]));
  const genders = ["पुरुष", "स्त्री", "इतर"];
  const courses = Object.values(COURSE_LABELS);
  const n = Math.max(vargs.length, castes.length, districts.length, genders.length, courses.length, BLOOD_GROUPS.length);
  for (let i = 0; i < n; i++) {
    const v = vargs[i];
    const c = castes[i];
    const d = districts[i];
    const vd = v ? districtById.get(v.district_id) : null;
    lists.addRow({
      varg: v ? vargLabel(v) : null, school: v?.school_name ?? null, taluka: v?.taluka ?? null,
      district: vd ? vd.name_mr : null,
      caste_mr: c?.caste_name_mr ?? null, caste_en: c?.caste_name_en ?? null,
      dist_mr: d?.name_mr ?? null, dist_en: d?.name_en ?? null,
      gender: genders[i] ?? null, course: courses[i] ?? null, blood: BLOOD_GROUPS[i] ?? null,
    });
  }
  const listHeader = lists.getRow(1);
  listHeader.font = { bold: true, color: { argb: "FFFFFFFF" } };
  listHeader.eachCell((cell) => { if (cell.value) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: BRAND } }; });
  lists.views = [{ state: "frozen", ySplit: 1 }];

  // A warning rather than a stop, so a value typed by hand is not refused by
  // Excel; the import checks every value anyway.
  const dropdown = (formula, title) => ({
    type: "list", allowBlank: true, formulae: [formula],
    showErrorMessage: true, errorStyle: "warning", errorTitle: title,
    error: "This value is not in the list. The import will check it.",
  });
  if (vargs.length) ws.dataValidations.add(span("varg"), dropdown(`${SHEET.lists}!$A$2:$A$${vargs.length + 1}`, "Varg"));
  if (castes.length) ws.dataValidations.add(span("caste"), dropdown(`${SHEET.lists}!$F$2:$F$${castes.length + 1}`, "Caste"));
  ws.dataValidations.add(span("gender"), dropdown(`${SHEET.lists}!$L$2:$L$4`, "Gender"));
  if (type === "school") {
    ws.dataValidations.add(span("standard"), dropdown(`"${Array.from({ length: 12 }, (_, i) => i + 1).join(",")}"`, "Standard"));
  } else {
    ws.dataValidations.add(span("course"), dropdown(`${SHEET.lists}!$M$2:$M$${courses.length + 1}`, "Course"));
    ws.dataValidations.add(span("bloodGroup"), dropdown(`${SHEET.lists}!$N$2:$N$${BLOOD_GROUPS.length + 1}`, "Blood group"));
    if (districts.length) ws.dataValidations.add(span("district"), dropdown(`${SHEET.lists}!$I$2:$I$${districts.length + 1}`, "District"));
  }

  // ── Instructions sheet
  const guide = wb.addWorksheet(SHEET.guide);
  guide.columns = [{ width: 38 }, { width: 12 }, { width: 70 }, { width: 34 }];
  const title = type === "school" ? "शालेय विद्यार्थी (School Students)" : "महाविद्यालयीन विद्यार्थी (College Students)";
  const example = { varg: vargs[0] ? vargLabel(vargs[0]) : "12", caste: castes[0]?.caste_name_mr ?? "", ...EXAMPLES[type] };
  const lines = [
    [`विद्यार्थी नोंदणी — Excel import — ${title}`],
    [],
    [`1. Fill one row per student on the "${SHEET.data}" sheet, starting at row 2. Do not change row 1.`],
    ["2. Columns marked * are required; the others may be left blank."],
    ["3. The Varg must be inside your jurisdiction (see the Lists sheet for IDs and names)."],
    [`4. At most ${IMPORT_MAX_ROWS.toLocaleString("en-IN")} rows per file. Save as Excel Workbook (.xlsx).`],
    ["5. Duplicates are skipped: a student already registered (in this file or before) is not imported again."],
    ["6. The declaration (घोषणापत्र / संमती) is confirmed once for the whole file in the import dialog."],
    [],
    ["Column", "Required", "Rules", "Example"],
    ...columns.map((c) => [`${c.en}\n${c.mr}`, c.required ? "Required" : "Optional", RULES[c.key] ?? "", example[c.key] ?? ""]),
  ];
  lines.forEach((values) => guide.addRow(values));
  guide.getRow(1).font = { bold: true, size: 14, color: { argb: BRAND } };
  const tableTop = 10;
  const tableHead = guide.getRow(tableTop);
  tableHead.font = { bold: true, color: { argb: "FFFFFFFF" } };
  tableHead.eachCell((cell) => { cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: BRAND } }; cell.border = BORDER; });
  for (let r = tableTop + 1; r <= tableTop + columns.length; r++) {
    const row = guide.getRow(r);
    row.alignment = { wrapText: true, vertical: "top" };
    row.eachCell((cell) => { cell.border = BORDER; });
    const required = row.getCell(2);
    required.font = { bold: true, color: { argb: required.value === "Required" ? "FFDC2626" : "FF7B8AA3" } };
  }

  wb.views = [{ activeTab: 0 }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export { cellText };
