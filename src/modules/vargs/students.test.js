// Bulk upload / download of a varg's students: the format, the row rules,
// duplicate detection, and that a downloaded file uploads back unchanged.
// Run with: npm test

import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import {
  parseDob, checkRow, checkRows, markDuplicates, summarise, duplicateKey, parseCsv,
  readStudentFile, buildStudentWorkbook, buildStudentCsv, COLUMNS, STUDENT_MAX_ROWS,
} from "./students.sheet.js";

const TODAY = "2026-12-16";

const raw = (over = {}) => ({
  sr_no: "1", class_name: "7", full_name: "आर्या संदीप पाटील", mobile: "9876543210",
  date_of_birth: "05-06-2012", category: "OBC", pramukh_name: "सुनीता पाटील", age: "12", ...over,
});
const check = (over) => checkRow({ row: 2, raw: raw(over) });
const fields = (r) => r.errors.map((e) => e.field);

// ── the format ──────────────────────────────────────────────────────────────

test("the columns are the programme's standard format, in order", () => {
  assert.deepEqual(COLUMNS.map((c) => c.label),
    ["Sr. No.", "Class", "Full Name", "Leader", "Mobile No.", "Date of Birth", "Category", "Age"]);
  assert.deepEqual(COLUMNS.filter((c) => c.required).map((c) => c.label), ["Sr. No.", "Class", "Full Name", "Leader"]);
});

// ── dates ───────────────────────────────────────────────────────────────────

test("a date of birth is read as DD-MM-YYYY", () => {
  assert.deepEqual(parseDob("05-06-2012", TODAY), { iso: "2012-06-05", display: "05-06-2012" });
  assert.deepEqual(parseDob("5/6/2012", TODAY), { iso: "2012-06-05", display: "05-06-2012" });
  assert.deepEqual(parseDob("05.06.2012", TODAY), { iso: "2012-06-05", display: "05-06-2012" });
  // What an Excel date cell reads as.
  assert.deepEqual(parseDob("2012-06-05", TODAY), { iso: "2012-06-05", display: "05-06-2012" });
});

test("impossible, future and malformed dates are refused", () => {
  for (const bad of ["31-02-2012", "29-02-2013", "00-01-2012", "12-13-2012", "17-12-2026", "16-12-2026", "01-01-1899",
    "2012/06/05", "05-06-12", "June 5 2012", ""]) {
    assert.ok(parseDob(bad, TODAY).error, bad);
  }
  assert.ok(parseDob("29-02-2012", TODAY).iso, "a leap day is real");
});

// ── rows ────────────────────────────────────────────────────────────────────

test("a complete row passes and is normalised", () => {
  const r = check({ full_name: "  आर्या   संदीप  पाटील ", mobile: "+91 98765-43210", date_of_birth: "5/6/2012" });
  assert.deepEqual(r.errors, []);
  assert.equal(r.data.full_name, "आर्या संदीप पाटील");
  assert.equal(r.data.mobile, "9876543210");
  assert.equal(r.data.date_of_birth, "2012-06-05");
  assert.equal(r.values.date_of_birth, "05-06-2012");
});

test("sr. no., class, full name and leader are required; the rest are not", () => {
  const r = check({ sr_no: "", class_name: "", full_name: "", pramukh_name: "" });
  assert.deepEqual(fields(r).sort(), ["class_name", "full_name", "pramukh_name", "sr_no"]);
  assert.equal(r.data, null);
  const optional = check({ mobile: "", date_of_birth: "", category: "", age: "" });
  assert.deepEqual(optional.errors, []);
  assert.equal(optional.data.date_of_birth, null);
  assert.equal(optional.data.age, null);
  assert.equal(optional.data.mobile, "");
  assert.equal(optional.data.sr_no, 1);
});

test("sr. no. is a positive whole number", () => {
  for (const bad of ["0", "-1", "1.5", "abc", "1a"]) {
    assert.ok(fields(check({ sr_no: bad })).includes("sr_no"), bad);
  }
  assert.equal(check({ sr_no: "12" }).data.sr_no, 12);
  assert.equal(check({ sr_no: "३" }).data.sr_no, 3, "Marathi digits");
  assert.equal(check({ sr_no: "4.0" }).data.sr_no, 4);
});

test("age, when given, is a whole number of years from 1 to 100", () => {
  assert.equal(check({ age: "12" }).data.age, 12);
  assert.equal(check({ age: " १४ " }).data.age, 14, "Marathi digits");
  for (const bad of ["0", "101", "-5", "12.5", "twelve", "12 years"]) {
    assert.ok(fields(check({ age: bad })).includes("age"), bad);
  }
});

test("a date of birth, when given, must still be valid", () => {
  assert.ok(fields(check({ date_of_birth: "31-02-2012" })).includes("date_of_birth"));
});

test("a mobile number, when given, is a 10-digit Indian mobile", () => {
  for (const bad of ["12345", "5876543210", "98765432101", "abcdefghij"]) {
    assert.ok(fields(check({ mobile: bad })).includes("mobile"), bad);
  }
  assert.deepEqual(check({ mobile: "09876543210" }).errors, []);
});

test("names allow any script but not digits or symbols", () => {
  for (const ok of ["Aarya S. Patil", "D'Souza", "Patil-Deshmukh", "आर्या पाटील"]) {
    assert.deepEqual(check({ full_name: ok }).errors, [], ok);
  }
  for (const bad of ["Aarya 2", "=HYPERLINK(1)", "A", "<b>x</b>"]) {
    assert.ok(fields(check({ full_name: bad })).includes("full_name"), bad);
  }
  assert.ok(fields(check({ pramukh_name: "Pramukh 1" })).includes("pramukh_name"));
  assert.ok(fields(check({ pramukh_name: "" })).includes("pramukh_name"), "the leader is required");
});

test("over-long values are refused", () => {
  assert.ok(fields(check({ class_name: "x".repeat(51) })).includes("class_name"));
  assert.ok(fields(check({ full_name: "अ".repeat(151) })).includes("full_name"));
  assert.ok(fields(check({ category: "x".repeat(101) })).includes("category"));
});

// ── duplicates ──────────────────────────────────────────────────────────────

test("the same student twice in a file is a duplicate, case and spacing aside", () => {
  const rows = checkRows([
    { row: 2, raw: raw({ full_name: "Aarya Patil" }) },
    { row: 3, raw: raw({ full_name: "  aarya   PATIL " }) },
    { row: 4, raw: raw({ full_name: "Aarya Patil", date_of_birth: "06-06-2012" }) },
  ]);
  markDuplicates(rows);
  assert.equal(rows[0].data !== null, true);
  assert.equal(rows[1].data, null);
  assert.match(rows[1].errors[0].message, /row 2/);
  assert.equal(rows[1].errors[0].kind, "duplicate");
  assert.equal(rows[2].data !== null, true, "a different birth date is a different student");
});

test("without a date of birth, the same name in the same class is a duplicate", () => {
  const rows = checkRows([
    { row: 2, raw: raw({ full_name: "Aarya Patil", date_of_birth: "" }) },
    { row: 3, raw: raw({ full_name: "aarya patil", date_of_birth: "" }) },
    { row: 4, raw: raw({ full_name: "Aarya Patil", date_of_birth: "", class_name: "8" }) },
    { row: 5, raw: raw({ full_name: "Aarya Patil" }) },
  ]);
  markDuplicates(rows, new Map());
  assert.deepEqual(rows.map((r) => r.data !== null), [true, false, true, true]);
  assert.match(rows[1].errors[0].message, /row 2/);
  const existing = checkRows([{ row: 2, raw: raw({ full_name: "Aarya Patil", date_of_birth: "" }) }]);
  markDuplicates(existing, new Map([[duplicateKey("Aarya Patil", null, "7"), 9]]));
  assert.equal(existing[0].errors[0].kind, "duplicate");
});

test("a student already on the varg's list is a duplicate", () => {
  const rows = checkRows([{ row: 2, raw: raw() }, { row: 3, raw: raw({ class_name: "" }) }]);
  markDuplicates(rows, new Map([[duplicateKey("आर्या संदीप पाटील", "2012-06-05"), 7]]));
  assert.equal(rows[0].data, null);
  assert.equal(rows[0].errors[0].kind, "duplicate");
  assert.deepEqual(summarise(rows), { total: 2, valid: 0, duplicates: 1, failed: 1 });
});

// ── CSV ─────────────────────────────────────────────────────────────────────

test("CSV fields may be quoted, hold commas, quotes and line breaks", () => {
  assert.deepEqual(parseCsv('a,"b, c","d ""e"""\r\n1,"two\nlines",3\n'), [
    ["a", "b, c", 'd "e"'],
    ["1", "two\nlines", "3"],
  ]);
});

const STUDENTS = [
  { class_name: "7", full_name: "आर्या संदीप पाटील", mobile: "9876543210", date_of_birth: "05-06-2012", category: "OBC", pramukh_name: "सुनीता पाटील", age: "12" },
  { class_name: "8th", full_name: "Rohan D'Souza", mobile: "", date_of_birth: "", category: "=1+1", pramukh_name: "Anil Joshi", age: "" },
];

const valuesOf = (rows) => rows.map(({ raw: r }) => ({
  class_name: r.class_name, full_name: r.full_name, mobile: r.mobile,
  date_of_birth: r.date_of_birth, category: r.category, pramukh_name: r.pramukh_name, age: r.age,
}));

test("a downloaded Excel file uploads back unchanged", async () => {
  const rows = await readStudentFile(await buildStudentWorkbook({ students: STUDENTS }), "students.xlsx");
  assert.deepEqual(valuesOf(rows), STUDENTS);
  assert.deepEqual(rows.map((r) => r.raw.sr_no), ["1", "2"]);
  assert.deepEqual(rows.map((r) => r.row), [2, 3]);
  assert.deepEqual(checkRows(rows).map((r) => r.errors), [[], []], "a download passes the upload rules");
});

test("a download keeps the stored Sr. No. and numbers rows without one", async () => {
  const rows = await readStudentFile(await buildStudentWorkbook({ students: [{ ...STUDENTS[0], sr_no: 7 }, STUDENTS[1]] }), "s.xlsx");
  assert.deepEqual(rows.map((r) => r.raw.sr_no), ["7", "2"]);
});

test("a downloaded CSV file uploads back unchanged, Marathi and all", async () => {
  const csv = buildStudentCsv(STUDENTS);
  assert.equal(csv.subarray(0, 3).toString("hex"), "efbbbf", "UTF-8 BOM for Excel");
  assert.match(csv.toString("utf8"), /'=1\+1/, "a formula-like value is guarded");
  const rows = await readStudentFile(csv, "students.csv");
  assert.deepEqual(valuesOf(rows), STUDENTS);
});

test("the template has the header and no students", async () => {
  await assert.rejects(readStudentFile(await buildStudentWorkbook({ guide: true }), "t.xlsx"), /no student rows/);
  const csv = buildStudentCsv([]).toString("utf8").replace(/^﻿/, "");
  assert.equal(csv, "Sr. No.,Class,Full Name,Leader,Mobile No.,Date of Birth,Category,Age\r\n");
});

test("headers are matched loosely and missing optional columns are blank", async () => {
  const csv = Buffer.from("SR NO,class *,Name,Leader Name\n1,5,Aarya Patil,Anil Joshi\n");
  const [row] = await readStudentFile(csv, "x.csv");
  assert.equal(row.raw.full_name, "Aarya Patil");
  assert.equal(row.raw.pramukh_name, "Anil Joshi");
  assert.equal(row.raw.date_of_birth, "");
  assert.equal(row.raw.mobile, "");
  assert.equal(row.raw.age, "");
});

test("a file made with the older template (Mobile Number, Pramukh Name, no Age) still reads", async () => {
  const csv = Buffer.from("Sr. No.,Class,Full Name,Mobile Number,Date of Birth,Category,Pramukh Name\n1,5,Aarya Patil,9876543210,05-06-2012,OBC,Anil Joshi\n");
  const [row] = await readStudentFile(csv, "x.csv");
  assert.equal(row.raw.pramukh_name, "Anil Joshi");
  assert.equal(row.raw.mobile, "9876543210");
  assert.deepEqual(checkRow(row).errors, []);
});

test("a semicolon-separated CSV is read too", async () => {
  const csv = Buffer.from("Sr. No.;Class;Full Name;Leader\n1;5;Aarya Patil;Anil Joshi\n");
  const [row] = await readStudentFile(csv, "x.csv");
  assert.equal(row.raw.class_name, "5");
});

test("a real Excel date in the date column reads as DD-MM-YYYY", async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Students");
  ws.addRow(["Sr. No.", "Class", "Full Name", "Leader", "Mobile No.", "Date of Birth", "Age"]);
  ws.addRow([1, 5, "Aarya Patil", "Anil Joshi", 9876543210, new Date(Date.UTC(2012, 5, 5)), 12]);
  ws.addRow([2, 6, "Rohan Patil", "Anil Joshi", "", 41065]); // a serial number: 05-06-2012
  const rows = await readStudentFile(Buffer.from(await wb.xlsx.writeBuffer()), "x.xlsx");
  assert.deepEqual(rows.map((r) => r.raw.date_of_birth), ["05-06-2012", "05-06-2012"]);
  assert.equal(rows[0].raw.mobile, "9876543210");
  assert.deepEqual(rows.map((r) => r.raw.age), ["12", ""]);
});

test("whole-file problems are reported against the file", async () => {
  await assert.rejects(readStudentFile(Buffer.from("Sr. No.,Class,Full Name\n1,5,A B\n"), "x.csv"), /Leader/);
  await assert.rejects(readStudentFile(Buffer.from("Class,Full Name,Leader\n5,A B,C D\n"), "x.csv"), /Sr\. No\./);
  await assert.rejects(readStudentFile(Buffer.from([0x53, 0x72, 0xe9, 0x0a]), "x.csv"), /UTF-8/);
  await assert.rejects(readStudentFile(Buffer.from("not a workbook"), "x.xlsx"), /not an Excel workbook/);
  await assert.rejects(readStudentFile(Buffer.from("Sr. No.,Class,Full Name,Leader\n,,,\n"), "x.csv"), /no student rows/);
  await assert.rejects(readStudentFile(Buffer.alloc(0), "x.csv"), /empty/);
  await assert.rejects(
    readStudentFile(Buffer.from("Sr. No.,Class,Name,Full Name,Leader\n"), "x.csv"),
    /more than once/,
  );
  const many = ["Sr. No.,Class,Full Name,Leader", ...Array.from({ length: STUDENT_MAX_ROWS + 1 }, (_, i) => `${i + 1},5,Student ${"a".repeat(i % 5 + 1)},Anil Joshi`)];
  await assert.rejects(readStudentFile(Buffer.from(many.join("\n")), "x.csv"), /more than 1,000/);
});
