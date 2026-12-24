import ExcelJS from "exceljs";
import path from "path";
import { AppError } from "../../lib/errors.js";
import { cellText, normaliseMobile, zipUnpackedSize, norm, asciiDigits } from "../varg-activities/activities.import.js";

// Bulk upload and download of one Amrut Varg's students.
//
// One format for both directions, as the programme specifies it:
//
//   Sr. No.* | Class* | Full Name* | Leader* | Mobile No. | Date of Birth | Category | Age
//
// (* required). Leader is stored in the pramukh_name column; files made with
// the older template (Mobile Number, Pramukh Name, no Age) still read.
// with dates written DD-MM-YYYY. A file the page downloads can be uploaded
// again unchanged. Excel (.xlsx) and CSV are both read and both written.
//
// Everything here is pure apart from reading and writing files: the route
// supplies the varg and the students already on record, and does the inserts.

export const STUDENT_MAX_ROWS = 1000;
// A thousand rows of text is well under a megabyte unpacked; anything near
// this is a zip bomb, not a sheet.
const MAX_UNPACKED_BYTES = 50 * 1024 * 1024;

export const MAX = { className: 50, name: 150, category: 100, srNo: 999999 };

// A student's age in whole years.
export const AGE = { min: 1, max: 100 };

export const SHEET = { data: "Students", guide: "Instructions" };

// Required columns must be in the header row, and filled on every row; an
// optional column may be absent from the file or left blank.
export const COLUMNS = [
  { key: "sr_no", label: "Sr. No.", required: true, width: 8, aliases: ["sr no", "srno", "serial no", "serial number", "s no", "sno", "अ क्र"] },
  { key: "class_name", label: "Class", required: true, width: 12, aliases: ["standard", "std", "इयत्ता", "वर्ग"] },
  { key: "full_name", label: "Full Name", required: true, width: 32, aliases: ["name", "student name", "पूर्ण नाव", "नाव"] },
  { key: "pramukh_name", label: "Leader", required: true, width: 28, aliases: ["leader name", "pramukh name", "pramukh", "प्रमुख", "प्रमुखाचे नाव"] },
  { key: "mobile", label: "Mobile No.", required: false, width: 16, aliases: ["mobile", "mobile number", "contact number", "मोबाईल क्रमांक"] },
  { key: "date_of_birth", label: "Date of Birth", required: false, width: 15, aliases: ["dob", "birth date", "जन्मतारीख", "जन्म दिनांक"] },
  { key: "category", label: "Category", required: false, width: 16, aliases: ["caste", "caste / category", "प्रवर्ग"] },
  { key: "age", label: "Age", required: false, width: 8, aliases: ["age (years)", "age in years", "वय"] },
];

const COLUMN = Object.fromEntries(COLUMNS.map((c) => [c.key, c]));

export const RULES = {
  sr_no: "Required. The row's serial number, a whole number: 1, 2, 3 …",
  class_name: `Required. Up to ${MAX.className} characters, e.g. 5, 7th, इयत्ता ८ वी.`,
  full_name: `Required. Letters (any script), spaces, dots, apostrophes and hyphens; up to ${MAX.name} characters.`,
  pramukh_name: "Required. The Amrut Varg Leader (Pramukh) of this student. Same rules as Full Name.",
  mobile: "Optional. 10 digits starting 6-9 (a +91 / 0 prefix and spaces are removed).",
  date_of_birth: "Optional. DD-MM-YYYY, e.g. 05-06-2012. If given, must be a real date in the past.",
  category: `Optional. Up to ${MAX.category} characters, e.g. Open, OBC, SC, ST, NT, VJ, SBC, EWS.`,
  age: `Optional. Age in whole years, ${AGE.min} to ${AGE.max}, e.g. 12.`,
};

// ── Text helpers ────────────────────────────────────────────────────────────

const oneLine = (s) => String(s ?? "").normalize("NFC").replace(/\s+/g, " ").trim();

// A header as typed: dots, the required marker and an "(optional)" note are
// not part of the name, so "Sr. No.", "Sr No" and "SR.NO *" are one column.
const normHeader = (s) =>
  norm(String(s ?? "").replace(/\*/g, " ").replace(/\((optional|required|ऐच्छिक|आवश्यक)\)/gi, " ").replace(/\./g, " "));

const HEADER_KEY = new Map();
for (const c of COLUMNS) {
  for (const name of [c.label, c.key, ...c.aliases]) HEADER_KEY.set(normHeader(name), c.key);
}
export const columnKeyFor = (header) => HEADER_KEY.get(normHeader(header)) ?? null;

// Letters in any script (Marathi names are Devanagari, with their matras),
// with spaces, dots, apostrophes and hyphens between them.
const NAME = /^[\p{L}\p{M}][\p{L}\p{M} .'’-]*$/u;
const MOBILE = /^[6-9]\d{9}$/;

const pad = (n) => String(n).padStart(2, "0");

// ── Dates ───────────────────────────────────────────────────────────────────

// An Excel date cell, as ExcelJS reads it: a Date at UTC midnight.
const fromDate = (d) => `${pad(d.getUTCDate())}-${pad(d.getUTCMonth() + 1)}-${d.getUTCFullYear()}`;

// Excel's serial day numbers start at 30-12-1899; the top is 31-12-9999.
const fromSerial = (n) => fromDate(new Date(Date.UTC(1899, 11, 30) + Math.round(n) * 86400000));

function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Reads a date of birth. DD-MM-YYYY is the format; "/" and "." separators
 * and one-digit days or months are accepted, as is the YYYY-MM-DD an Excel
 * date cell reads as. Returns { iso, display } or { error }.
 */
export function parseDob(raw, today = todayIso()) {
  const s = String(raw ?? "").trim();
  let d, m, y;
  let hit = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
  if (hit) [, d, m, y] = hit.map(Number);
  else if ((hit = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s))) [, y, m, d] = hit.map(Number);
  else return { error: "Enter the date of birth as DD-MM-YYYY" };

  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    return { error: `${s} is not a real date` };
  }
  const iso = `${y}-${pad(m)}-${pad(d)}`;
  if (y < 1900) return { error: "The date of birth is too far in the past" };
  if (iso >= today) return { error: "The date of birth must be in the past" };
  return { iso, display: `${pad(d)}-${pad(m)}-${y}` };
}

// The cell's text, except that a date of birth held as a real Excel date (or
// its serial number) is written out DD-MM-YYYY rather than as ISO.
function dobText(value) {
  const v = value && typeof value === "object" && ("formula" in value || "sharedFormula" in value) ? value.result : value;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? "" : fromDate(v);
  if (typeof v === "number" && v >= 1 && v < 2958466) return fromSerial(v);
  return cellText(value);
}

// ── Checking rows ───────────────────────────────────────────────────────────

function nameIssues(value, label, required) {
  if (!value) return required ? [`${label} is required`] : [];
  if (value.length > MAX.name) return [`${label} cannot exceed ${MAX.name} characters`];
  if (!NAME.test(value)) return [`${label} may contain only letters, spaces, dots, apostrophes and hyphens`];
  if (value.length < 2) return [`${label} must be at least 2 letters long`];
  return [];
}

/**
 * Checks one row. `raw` holds the text of each column by key. Returns
 * { row, values, errors, data }: `values` is the row as it will be shown and
 * saved (trimmed, the mobile number cleaned, the date DD-MM-YYYY), `errors`
 * is [{ field, message }], and `data` — what is inserted — is null whenever
 * there is an error.
 */
export function checkRow({ row, raw }) {
  const values = Object.fromEntries(COLUMNS.map((c) => [c.key, oneLine(raw?.[c.key])]));
  const errors = [];
  const fail = (field, message) => errors.push({ field, message });

  values.sr_no = asciiDigits(values.sr_no).replace(/\.0+$/, "");
  let srNo = null;
  if (!values.sr_no) fail("sr_no", "Sr. No. is required");
  else if (!/^\d+$/.test(values.sr_no) || Number(values.sr_no) < 1 || Number(values.sr_no) > MAX.srNo) {
    fail("sr_no", "Sr. No. must be a whole number such as 1, 2, 3");
  } else {
    srNo = Number(values.sr_no);
    values.sr_no = String(srNo);
  }

  if (!values.class_name) fail("class_name", "Class is required");
  else if (values.class_name.length > MAX.className) fail("class_name", `Class cannot exceed ${MAX.className} characters`);

  nameIssues(values.full_name, "Full Name", true).forEach((m) => fail("full_name", m));

  values.mobile = normaliseMobile(values.mobile);
  if (values.mobile && !MOBILE.test(values.mobile)) fail("mobile", "Mobile No. must be 10 digits starting with 6-9");

  let iso = null;
  if (values.date_of_birth) {
    const dob = parseDob(values.date_of_birth);
    if (dob.error) fail("date_of_birth", dob.error);
    else {
      iso = dob.iso;
      values.date_of_birth = dob.display;
    }
  }

  if (values.category.length > MAX.category) fail("category", `Category cannot exceed ${MAX.category} characters`);
  nameIssues(values.pramukh_name, "Leader", true).forEach((m) => fail("pramukh_name", m));

  values.age = asciiDigits(values.age).replace(/\.0+$/, "");
  let age = null;
  if (values.age) {
    if (!/^\d+$/.test(values.age) || Number(values.age) < AGE.min || Number(values.age) > AGE.max) {
      fail("age", `Age must be a whole number of years from ${AGE.min} to ${AGE.max}`);
    } else {
      age = Number(values.age);
      values.age = String(age);
    }
  }

  const data = errors.length ? null : {
    sr_no: srNo,
    class_name: values.class_name,
    full_name: values.full_name,
    mobile: values.mobile,
    date_of_birth: iso,
    category: values.category,
    pramukh_name: values.pramukh_name,
    age,
  };
  return { row, values, errors, data };
}

export const checkRows = (rows) => rows.map(checkRow);

// The key that makes two rows the same student within one varg: the name
// (case and spacing aside) and the date of birth (YYYY-MM-DD); without a date
// of birth, the name and the class.
export const duplicateKey = (fullName, isoDob, className = "") =>
  isoDob ? `${norm(fullName)}|${isoDob}` : `${norm(fullName)}|class:${norm(className)}`;

/**
 * Marks repeats among the rows that passed: a student listed twice in the
 * file, or one already on the varg's list (`existing`: Map of
 * duplicateKey → student id). A duplicate's error carries kind "duplicate",
 * so it is counted as skipped rather than failed.
 */
export function markDuplicates(checked, existing = new Map()) {
  const seen = new Map();
  for (const r of checked) {
    if (!r.data) continue;
    const key = duplicateKey(r.data.full_name, r.data.date_of_birth, r.data.class_name);
    if (existing.has(key)) {
      r.errors.push({ field: "full_name", message: `Already in this varg's student list (${sameAs(r.data)})`, kind: "duplicate" });
      r.data = null;
    } else if (seen.has(key)) {
      r.errors.push({ field: "full_name", message: `Same student as row ${seen.get(key)} of this file`, kind: "duplicate" });
      r.data = null;
    } else {
      seen.set(key, r.row);
    }
  }
}

export const sameAs = (d) => (d.date_of_birth ? "same name and date of birth" : "same name and class, no date of birth");

const isDuplicate = (r) => r.errors.length > 0 && r.errors.every((e) => e.kind === "duplicate");

export function summarise(checked) {
  const valid = checked.filter((r) => r.data).length;
  const duplicates = checked.filter(isDuplicate).length;
  return { total: checked.length, valid, duplicates, failed: checked.length - valid - duplicates };
}

// What the responses return: no internal `data`.
export const publicRows = (checked) => checked.map(({ row, values, errors, data }) => ({ row, values, errors, ok: Boolean(data) }));

// ── Reading a file ──────────────────────────────────────────────────────────

const fileError = (message) => new AppError("VALIDATION_ERROR", message, 422, [{ field: "file", message }]);

const NOT_XLSX = "This is not an Excel workbook (.xlsx). Open it in Excel and use Save As → Excel Workbook (.xlsx), then upload again.";

// Maps a header row (an array of header texts, 1-based column numbers in
// `cols`) to column keys, refusing repeats and missing required columns.
function mapHeader(headers, where) {
  const columnOf = {};
  const repeated = [];
  headers.forEach(({ text, col }) => {
    const key = columnKeyFor(text);
    if (!key) return;
    if (columnOf[key] !== undefined) repeated.push(COLUMN[key].label);
    else columnOf[key] = col;
  });
  if (repeated.length) throw fileError(`These columns appear more than once: ${repeated.join(", ")}.`);
  const missing = COLUMNS.filter((c) => c.required && columnOf[c.key] === undefined);
  if (missing.length) {
    throw fileError(
      `Required column${missing.length === 1 ? "" : "s"} missing from the header row of ${where}: ` +
      `${missing.map((c) => c.label).join(", ")}. Download the sample template and keep its header row.`
    );
  }
  return columnOf;
}

function collect(records, where) {
  const rows = [];
  for (const record of records) {
    if (!COLUMNS.some((c) => String(record.raw[c.key] ?? "").trim())) continue;
    if (rows.length === STUDENT_MAX_ROWS) {
      throw fileError(`The file has more than ${STUDENT_MAX_ROWS.toLocaleString("en-IN")} students. Split it into smaller files.`);
    }
    rows.push(record);
  }
  if (!rows.length) throw fileError(`${where} has no student rows under the header.`);
  return rows;
}

async function readXlsx(buffer) {
  const unpacked = zipUnpackedSize(buffer);
  if (unpacked == null) throw fileError(NOT_XLSX);
  if (unpacked > MAX_UNPACKED_BYTES) throw fileError(`The workbook is too large. Keep to one sheet of at most ${STUDENT_MAX_ROWS.toLocaleString("en-IN")} rows.`);

  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer);
  } catch {
    throw fileError(NOT_XLSX);
  }
  const ws = wb.getWorksheet(SHEET.data)
    ?? wb.worksheets.find((w) => w.name !== SHEET.guide)
    ?? wb.worksheets[0];
  if (!ws) throw fileError("The workbook has no sheets.");

  const headers = [];
  ws.getRow(1).eachCell({ includeEmpty: false }, (cell, col) => headers.push({ text: cellText(cell.value), col }));
  const where = `sheet "${ws.name}"`;
  const columnOf = mapHeader(headers, where);

  const records = [];
  ws.eachRow({ includeEmpty: false }, (excelRow, number) => {
    if (number === 1) return;
    const raw = {};
    for (const c of COLUMNS) {
      if (columnOf[c.key] === undefined) { raw[c.key] = ""; continue; }
      const value = excelRow.getCell(columnOf[c.key]).value;
      raw[c.key] = c.key === "date_of_birth" ? dobText(value) : cellText(value);
    }
    records.push({ row: number, raw });
  });
  return collect(records, where);
}

/**
 * Parses CSV text (RFC 4180: quoted fields, doubled quotes, CRLF or LF) into
 * an array of records, each an array of field strings.
 */
export function parseCsv(text, delimiter = ",") {
  const records = [];
  let record = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === delimiter) { record.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      record.push(field);
      records.push(record);
      record = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || record.length) { record.push(field); records.push(record); }
  return records;
}

// The delimiter of the header line: Excel writes ";" where "," is the
// decimal separator.
function delimiterOf(text) {
  const line = text.slice(0, text.search(/\r|\n|$/));
  const count = (ch) => line.split(ch).length - 1;
  return [",", ";", "\t"].reduce((best, ch) => (count(ch) > count(best) ? ch : best), ",");
}

// Undoes the guard buildStudentCsv puts in front of a value that a
// spreadsheet would otherwise run as a formula.
const unguard = (s) => (/^'[=+\-@]/.test(s) ? s.slice(1) : s);

function readCsv(buffer) {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw fileError("The CSV file is not UTF-8, so Marathi text would be garbled. In Excel use Save As → CSV UTF-8 (Comma delimited) (.csv), then upload again.");
  }
  text = text.replace(/^﻿/, "");
  const [header = [], ...body] = parseCsv(text, delimiterOf(text));
  const columnOf = mapHeader(header.map((h, i) => ({ text: h, col: i })), "the CSV file");
  const records = body.map((fields, i) => ({
    row: i + 2,
    raw: Object.fromEntries(COLUMNS.map((c) => [c.key, columnOf[c.key] === undefined ? "" : unguard(fields[columnOf[c.key]] ?? "")])),
  }));
  return collect(records, "The CSV file");
}

/**
 * Reads an uploaded student file into [{ row, raw }], `row` being the line
 * the spreadsheet shows. An .xlsx is recognised by its bytes, so a workbook
 * renamed .csv still reads; anything else must be a UTF-8 CSV. Problems with
 * the file as a whole throw a 422 naming the file.
 */
export async function readStudentFile(buffer, filename = "") {
  if (!buffer?.length) throw fileError("The file is empty.");
  const isZip = buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50;
  if (isZip) return readXlsx(buffer);
  if (path.extname(filename).toLowerCase() === ".xlsx") throw fileError(NOT_XLSX);
  return readCsv(buffer);
}

// ── Writing a file ──────────────────────────────────────────────────────────

const BRAND = "FFC56026";
const REQUIRED_FILL = "FFFCE8D8";
const OPTIONAL_FILL = "FFF1F5F9";
const thin = { style: "thin", color: { argb: "FFCFD9E8" } };
const BORDER = { top: thin, left: thin, bottom: thin, right: thin };

// One output row in sheet order. `students` carry the stored fields, with
// date_of_birth already DD-MM-YYYY.
const rowValues = (s, i) => [
  s.sr_no ?? i + 1, s.class_name ?? "", s.full_name ?? "", s.pramukh_name ?? "", s.mobile ?? "", s.date_of_birth ?? "",
  s.category ?? "", s.age ?? "",
];

/**
 * The workbook for the sample template (no students, with an Instructions
 * sheet) or for a download of a varg's students. Resolves to an .xlsx Buffer.
 */
export async function buildStudentWorkbook({ students = [], guide = false } = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Amrut Varg CMS";
  wb.created = new Date();

  const ws = wb.addWorksheet(SHEET.data, { views: [{ state: "frozen", ySplit: 1 }] });
  ws.columns = COLUMNS.map((c) => ({ key: c.key, width: c.width }));
  // Text columns, so Excel keeps "05-06-2012" and a mobile number as typed
  // instead of turning them into a date or a number.
  for (const key of ["class_name", "mobile", "date_of_birth"]) {
    ws.getColumn(COLUMNS.findIndex((c) => c.key === key) + 1).numFmt = "@";
  }

  const header = ws.getRow(1);
  COLUMNS.forEach((c, i) => {
    const cell = header.getCell(i + 1);
    cell.value = c.label;
    cell.font = { bold: true, color: { argb: c.required ? "FF7A2E0B" : "FF44546F" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: c.required ? REQUIRED_FILL : OPTIONAL_FILL } };
    cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
    cell.border = BORDER;
    cell.note = RULES[c.key];
  });
  header.height = 24;

  students.forEach((s, i) => {
    const row = ws.addRow(rowValues(s, i));
    // Written as strings, so a value can never be read back as a formula.
    // Sr. No. and Age stay numbers.
    row.eachCell((cell, col) => { if (col > 1 && col < COLUMNS.length) cell.value = String(cell.value ?? ""); });
  });

  if (guide) {
    const mobileCol = String.fromCharCode(65 + COLUMNS.findIndex((c) => c.key === "mobile"));
    ws.dataValidations.add(`${mobileCol}2:${mobileCol}${STUDENT_MAX_ROWS + 1}`, {
      type: "textLength", operator: "equal", allowBlank: true, formulae: [10],
      showErrorMessage: true, errorStyle: "warning", errorTitle: "Mobile Number",
      error: "A mobile number has exactly 10 digits.",
    });
    const colOf = (key) => String.fromCharCode(65 + COLUMNS.findIndex((c) => c.key === key));
    const ageCol = colOf("age");
    ws.dataValidations.add(`${ageCol}2:${ageCol}${STUDENT_MAX_ROWS + 1}`, {
      type: "whole", operator: "between", allowBlank: true, formulae: [AGE.min, AGE.max],
      showErrorMessage: true, errorStyle: "warning", errorTitle: "Age",
      error: `Age is a whole number of years from ${AGE.min} to ${AGE.max}. Leave it blank if not known.`,
    });
    const srCol = colOf("sr_no");
    ws.dataValidations.add(`${srCol}2:${srCol}${STUDENT_MAX_ROWS + 1}`, {
      type: "whole", operator: "greaterThan", allowBlank: true, formulae: [0],
      showErrorMessage: true, errorStyle: "warning", errorTitle: "Sr. No.",
      error: "Sr. No. is a whole number: 1, 2, 3 …",
    });

    const g = wb.addWorksheet(SHEET.guide);
    g.columns = [{ width: 18 }, { width: 12 }, { width: 80 }];
    const lines = [
      ["अमृत वर्ग विद्यार्थी — Bulk Upload"],
      [],
      [`1. Fill one row per student on the "${SHEET.data}" sheet, starting at row 2. Do not change row 1.`],
      ["2. Write dates as DD-MM-YYYY (the date columns are text, so Excel keeps them as typed)."],
      [`3. At most ${STUDENT_MAX_ROWS.toLocaleString("en-IN")} students per file. Save as Excel Workbook (.xlsx), or as CSV UTF-8 (.csv).`],
      ["4. Sr. No., Class, Full Name and Leader are required on every row. Mobile No., Date of Birth, Category and Age may be left blank."],
      ["5. A student already in the varg (same Full Name and Date of Birth — or, without a date of birth, same Full Name and Class) is skipped as a duplicate."],
      ["6. Rows with mistakes are not uploaded; the page lists each one with the reason."],
      [],
      ["Column", "Required", "Rules"],
      ...COLUMNS.map((c) => [c.label, c.required ? "Required" : "Optional", RULES[c.key]]),
    ];
    lines.forEach((values) => g.addRow(values));
    g.getRow(1).font = { bold: true, size: 14, color: { argb: BRAND } };
    const top = 10;
    g.getRow(top).font = { bold: true, color: { argb: "FFFFFFFF" } };
    g.getRow(top).eachCell((cell) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: BRAND } };
      cell.border = BORDER;
    });
    for (let r = top + 1; r <= top + COLUMNS.length; r++) {
      const row = g.getRow(r);
      row.alignment = { wrapText: true, vertical: "top" };
      row.eachCell((cell) => { cell.border = BORDER; });
      const req = row.getCell(2);
      req.font = { bold: true, color: { argb: req.value === "Required" ? "FFDC2626" : "FF7B8AA3" } };
    }
  }

  wb.views = [{ activeTab: 0 }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// A value a spreadsheet would run as a formula gets a leading apostrophe;
// readCsv takes it off again.
const guard = (v) => (/^[=+\-@\t\r]/.test(v) ? `'${v}` : v);
const csvField = (v) => {
  const s = guard(String(v ?? ""));
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/**
 * The same rows as CSV, UTF-8 with a byte-order mark so Excel shows Marathi
 * text correctly. Resolves to a Buffer.
 */
export function buildStudentCsv(students = []) {
  const lines = [COLUMNS.map((c) => c.label), ...students.map(rowValues)];
  return Buffer.from(`﻿${lines.map((l) => l.map(csvField).join(",")).join("\r\n")}\r\n`, "utf8");
}
