// Excel bulk import of student registrations: value parsing, row rules (the
// public form's, via its schema), the template read back, and the duplicate
// rules shared with the single-registration endpoints.
// Run with: npm test

import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import {
  COLUMNS, SHEET, columnKeyFor, parseGender, parseDate, parseStandard, parseCourse, parseBloodGroup,
  parseLanguages, indexStudentMasters, resolveVarg, resolveCaste, checkStudentRow, checkStudentRows,
  readStudentSheet, buildStudentTemplate, cellText,
} from "./students.import.js";
import { studentRecord, DuplicateIndex, sharedPlace, districtResolver } from "./students.duplicates.js";
import { buildErrorReport, reportSchema } from "../imports/report.js";

const MASTERS = {
  vargs: [
    { id: 11, varg_name: "वाघोली अमृत वर्ग", school_name: "जिल्हा परिषद शाळा, वाघोली", district_id: 16, vibhag_id: 2, taluka_id: 101, taluka: "हवेली" },
    { id: 12, varg_name: "वाघोली संध्या वर्ग", school_name: "जिल्हा परिषद शाळा, वाघोली", district_id: 16, vibhag_id: 2, taluka_id: 101, taluka: "हवेली" },
    { id: 13, varg_name: "लोणी वर्ग", school_name: "लोणी शाळा", district_id: 16, vibhag_id: 2, taluka_id: 101, taluka: "हवेली" },
    { id: 14, varg_name: "तळेगाव वर्ग", school_name: "तळेगाव शाळा", district_id: 16, vibhag_id: 2, taluka_id: 102, taluka: "मावळ" },
    { id: 15, varg_name: "Common Name", school_name: "A", district_id: 16, vibhag_id: 2, taluka_id: 102, taluka: "मावळ" },
    { id: 16, varg_name: "Common Name", school_name: "B", district_id: 16, vibhag_id: 2, taluka_id: 102, taluka: "मावळ" },
    { id: 30, varg_name: "नाशिक वर्ग", school_name: "नाशिक शाळा", district_id: 30, vibhag_id: 3, taluka_id: null, taluka: "निफाड" },
  ],
  castes: [{ id: 1, caste_name_mr: "मराठा", caste_name_en: "Maratha" }, { id: 2, caste_name_mr: "कुणबी", caste_name_en: "Kunbi" }],
  districts: [
    { id: 16, vibhag_id: 2, name_mr: "पुणे", name_en: "Pune", former_names: [] },
    { id: 30, vibhag_id: 3, name_mr: "नाशिक", name_en: "Nashik", former_names: [] },
  ],
  talukas: [{ id: 101, district_id: 16, name_mr: "हवेली", name_en: "Haveli", former_names: [] }],
};
const INDEX = indexStudentMasters(MASTERS);
const STATE = { level: "state" };
const resolver = districtResolver(MASTERS.districts);

const SCHOOL = {
  varg: "11", name: "आरव संदीप पाटील", gender: "पुरुष", dateOfBirth: "15-08-2013", caste: "मराठा",
  parentGuardianName: "संदीप पाटील", standard: "6", contactNumber: "",
};
const COLLEGE = {
  varg: "13", name: "प्रिया जाधव", mobile: "9876543210", education: "12th", gender: "Female",
  dateOfBirth: "02-03-2005", caste: "Kunbi", whatsappNumber: "9876543210", course: "BCA",
  address: "वाघोली, पुणे", parentGuardianName: "सुनील जाधव", district: "Pune", cityTaluka: "Haveli",
  pinCode: "412207", emergencyContactName: "सुनील", emergencyContactRelationship: "वडील",
  emergencyContactPhone: "9123456780", bloodGroup: "", email: "", rollNumber: "", languagesKnown: "", skills: "",
};
const school = (over = {}, scope = STATE) => checkStudentRow("school", { row: 2, raw: { ...SCHOOL, ...over } }, INDEX, scope);
const college = (over = {}, scope = STATE) => checkStudentRow("college", { row: 2, raw: { ...COLLEGE, ...over } }, INDEX, scope);
const fieldsOf = (r) => r.errors.map((e) => e.field);

// ── Values ──────────────────────────────────────────────────────────────────

test("headers are matched in Marathi or English, with or without the marker", () => {
  assert.equal(columnKeyFor("school", "ठिकाण / वर्ग"), "varg");
  assert.equal(columnKeyFor("school", "Varg / Location ID or Name *"), "varg");
  assert.equal(columnKeyFor("school", "कोणती इयत्ता?"), "standard");
  assert.equal(columnKeyFor("college", "आपत्कालीन संपर्क दूरध्वनी क्रमांक"), "emergencyContactPhone");
  assert.equal(columnKeyFor("college", "Computer / Digital Skills / Special Talents (optional)"), "skills");
  assert.equal(columnKeyFor("school", "Mobile Number"), null, "not a school column");
});

test("gender, date, standard, course, blood group and languages accept the usual spellings", () => {
  assert.equal(parseGender("पुरुष"), "MALE");
  assert.equal(parseGender(" female "), "FEMALE");
  assert.equal(parseGender("मुलगी"), "FEMALE");
  assert.equal(parseGender("x"), "");
  assert.equal(parseDate("15-08-2013"), "2013-08-15");
  assert.equal(parseDate("5/8/2013"), "2013-08-05");
  assert.equal(parseDate("१५-०८-२०१३"), "2013-08-15", "Marathi digits");
  assert.equal(parseDate("2013-08-15"), "2013-08-15", "an Excel date cell reads as ISO");
  assert.equal(parseDate("41501"), "2013-08-15", "an Excel serial");
  assert.equal(parseStandard("इयत्ता ६ वी"), "6");
  assert.equal(parseStandard("10th"), "10");
  assert.equal(parseCourse("B.Sc (IT)"), "BSC_IT");
  assert.equal(parseCourse("बी.सी.ए. (BCA)"), "BCA");
  assert.equal(parseCourse("btech cosmetics"), "BTECH_COSMETICS");
  assert.equal(parseBloodGroup("b +ve"), "B+");
  assert.equal(parseBloodGroup("O negative"), "O-");
  assert.deepEqual(parseLanguages("मराठी, हिंदी, इंग्रजी"), { languagesKnown: ["MARATHI", "HINDI", "ENGLISH"], otherLanguage: undefined });
  assert.deepEqual(parseLanguages("Marathi, Gujarati"), { languagesKnown: ["MARATHI", "OTHER"], otherLanguage: "Gujarati" });
});

test("a Varg is found by ID, the template's label, or a unique name", () => {
  assert.equal(resolveVarg("11", INDEX).varg.id, 11);
  assert.equal(resolveVarg("12 - वाघोली संध्या वर्ग", INDEX).varg.id, 12);
  assert.equal(resolveVarg("लोणी वर्ग", INDEX).varg.id, 13);
  assert.match(resolveVarg("Common Name", INDEX).error, /matches 2 Vargs.*15, 16/);
  assert.match(resolveVarg("जिल्हा परिषद शाळा, वाघोली", INDEX).error, /matches 2/, "a school shared by two vargs is ambiguous");
  assert.match(resolveVarg("999", INDEX).error, /No Amrut Varg with ID 999/);
  assert.match(resolveVarg("Nowhere", INDEX).error, /not an Amrut Varg/);
});

test("a caste is a master name, or इतर: <name>", () => {
  assert.equal(resolveCaste("Maratha", INDEX).casteId, 1);
  assert.equal(resolveCaste("कुणबी", INDEX).casteId, 2);
  assert.deepEqual(resolveCaste("इतर: माळी", INDEX), { casteId: "OTHER", otherCasteName: "माळी" });
  assert.deepEqual(resolveCaste("Other - Mali", INDEX), { casteId: "OTHER", otherCasteName: "Mali" });
  assert.match(resolveCaste("इतर", INDEX).error, /इतर: <caste name>/);
  assert.match(resolveCaste("Unknown", INDEX).error, /not on the Caste list/);
});

// ── Row rules ───────────────────────────────────────────────────────────────

test("a complete school row passes and is stored as the form would store it", () => {
  const r = school();
  assert.deepEqual(r.errors, []);
  assert.equal(r.data.amrutVargId, 11);
  assert.equal(r.data.course, "SCHOOL_STUDENT");
  assert.equal(r.data.gender, "MALE");
  assert.equal(r.data.dateOfBirth, "2013-08-15");
  assert.equal(r.data.standard, "6");
  assert.equal(r.data.casteId, 1);
  assert.equal(r.data.contactNumber, null);
  assert.equal(r.data.declarationAccepted, true);
  assert.equal(r.values.varg, "11 - वाघोली अमृत वर्ग");
});

test("every required school column is required; the contact number is optional but checked", () => {
  for (const key of COLUMNS.school.filter((c) => c.required).map((c) => c.key)) {
    const r = school({ [key]: "" });
    assert.equal(r.data, null, key);
    assert.ok(fieldsOf(r).includes(key), `${key}: ${JSON.stringify(r.errors)}`);
  }
  assert.equal(school({ contactNumber: "+91 98765 43210" }).data.contactNumber, "9876543210");
  assert.ok(fieldsOf(school({ contactNumber: "12345" })).includes("contactNumber"));
  assert.ok(fieldsOf(school({ standard: "13" })).includes("standard"));
  assert.ok(fieldsOf(school({ dateOfBirth: "31-02-2013" })).includes("dateOfBirth"));
  assert.ok(fieldsOf(school({ dateOfBirth: "01-01-2999" })).includes("dateOfBirth"));
  assert.ok(fieldsOf(school({ gender: "unknown" })).includes("gender"));
});

test("a complete college row passes; academic year and semester are not needed", () => {
  const r = college({ languagesKnown: "मराठी, हिंदी", bloodGroup: "b+", email: "p@example.com" });
  assert.deepEqual(r.errors, []);
  assert.equal(r.data.course, "BCA");
  assert.equal(r.data.district, "पुणे", "a district is stored under its Marathi name");
  assert.equal(r.data.cityTaluka, "हवेली");
  assert.equal(r.data.bloodGroup, "B+");
  assert.deepEqual(r.data.languagesKnown, ["MARATHI", "HINDI"]);
  assert.equal(r.data.academicYear, undefined);
});

test("every required college column is required and numbers are checked", () => {
  for (const key of COLUMNS.college.filter((c) => c.required).map((c) => c.key)) {
    const r = college({ [key]: "" });
    assert.equal(r.data, null, key);
    assert.ok(fieldsOf(r).includes(key), `${key}: ${JSON.stringify(r.errors)}`);
  }
  for (const key of ["mobile", "whatsappNumber", "emergencyContactPhone"]) {
    assert.ok(fieldsOf(college({ [key]: "12345" })).includes(key), key);
  }
  assert.ok(fieldsOf(college({ pinCode: "012345" })).includes("pinCode"));
  assert.ok(fieldsOf(college({ email: "not-an-email" })).includes("email"));
  assert.ok(fieldsOf(college({ course: "MBA" })).includes("course"));
  assert.ok(fieldsOf(college({ district: "Atlantis" })).includes("district"));
  assert.ok(fieldsOf(college({ bloodGroup: "Z" })).includes("bloodGroup"));
});

test("a Varg outside the caller's jurisdiction is refused", () => {
  const pune = { level: "district", districtId: 16, vibhagId: 2 };
  assert.deepEqual(school({}, pune).errors, []);
  assert.match(school({ varg: "30" }, pune).errors[0].message, /outside your jurisdiction/);
});

// ── Duplicates ──────────────────────────────────────────────────────────────

const rec = (type, over, opts = {}) => {
  const r = type === "school" ? school(over) : college(over);
  assert.deepEqual(r.errors, [], JSON.stringify(r.errors));
  return studentRecord(r.data, r.varg, { districtIdByName: resolver, ...opts });
};

test("places are compared from the most specific", () => {
  const a = rec("school", {});
  assert.equal(sharedPlace(a, rec("school", {})), "varg");
  assert.equal(sharedPlace(a, rec("school", { varg: "12" })), "school");
  assert.equal(sharedPlace(a, rec("school", { varg: "13" })), "taluka");
  assert.equal(sharedPlace(a, rec("school", { varg: "14" })), "district");
  assert.equal(sharedPlace(a, rec("school", { varg: "30" })), null);
});

test("school rule 1: name + DOB + parent, in the same Varg, school, taluka or district", () => {
  const index = new DuplicateIndex([rec("school", {}, { id: 7 })]);
  assert.match(index.find(rec("school", {})).message, /record #7.*parent.*same Varg/);
  assert.match(index.find(rec("school", { varg: "12", standard: "7" })).message, /same School/);
  assert.match(index.find(rec("school", { varg: "13", standard: "7" })).message, /same Taluka/);
  assert.match(index.find(rec("school", { varg: "14", name: "  आरव   संदीप पाटील ", standard: "7" })).message, /same District/);
  assert.equal(index.find(rec("school", { varg: "30" })), null, "another district is not a duplicate");
});

test("school rule 2: name + DOB + standard in the same taluka or district", () => {
  const index = new DuplicateIndex([rec("school", {}, { id: 7 })]);
  assert.match(index.find(rec("school", { varg: "14", parentGuardianName: "आई पाटील" })).message, /class \/ standard in another Varg in the same District/);
  assert.equal(index.find(rec("school", { varg: "14", parentGuardianName: "आई पाटील", standard: "7" })), null);
});

test("school rule 3: contact number + name anywhere; twins and siblings are not duplicates", () => {
  const index = new DuplicateIndex([rec("school", { contactNumber: "9876543210" }, { id: 7 })]);
  assert.match(index.find(rec("school", { varg: "30", contactNumber: "9876543210", dateOfBirth: "01-01-2012" })).message, /contact number/);
  assert.equal(index.find(rec("school", { name: "अनया संदीप पाटील", contactNumber: "9876543210" })), null, "twin / sibling");
  assert.equal(index.find(rec("school", { name: "अनया संदीप पाटील" })), null, "twin: same parent and DOB, another name");
});

test("college rules: mobile anywhere, or name + DOB in the same Varg, taluka or district", () => {
  const index = new DuplicateIndex([rec("college", {}, { id: 9 })]);
  assert.match(index.find(rec("college", { varg: "30", name: "Other Person", dateOfBirth: "01-01-2004", district: "Nashik" })).message, /same mobile/);
  assert.match(index.find(rec("college", { mobile: "9000000001", varg: "14" })).message, /same name and date of birth in another Varg in the same District/);
  assert.equal(index.find(rec("college", { mobile: "9000000001", varg: "30", district: "Nashik" })), null);
  assert.equal(index.find(rec("school", {})), null, "a school record never matches a college one");
});

test("rows of one file are checked against each other", () => {
  const rows = [
    { row: 2, raw: { ...SCHOOL } },
    { row: 3, raw: { ...SCHOOL, varg: "13", standard: "7" } },
    { row: 4, raw: { ...SCHOOL, name: "Someone Else" } },
  ];
  const checked = checkStudentRows("school", rows, INDEX, STATE);
  const index = new DuplicateIndex();
  const outcome = checked.map((r) => {
    const record = studentRecord(r.data, r.varg, { row: r.row });
    const dup = index.find(record);
    if (!dup) index.add(record);
    return dup?.message ?? null;
  });
  assert.equal(outcome[0], null);
  assert.match(outcome[1], /row 2 in this file.*same Taluka/);
  assert.equal(outcome[2], null);
});

// ── Workbooks ───────────────────────────────────────────────────────────────

async function filled(type, rows) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await buildStudentTemplate(type, MASTERS));
  const ws = wb.getWorksheet(SHEET.data);
  rows.forEach((values, i) => {
    COLUMNS[type].forEach((c, j) => { if (values[c.key] !== undefined) ws.getRow(i + 2).getCell(j + 1).value = values[c.key]; });
  });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

test("both templates read back through the importer, Marathi intact", async () => {
  for (const [type, row] of [["school", SCHOOL], ["college", COLLEGE]]) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await buildStudentTemplate(type, MASTERS));
    assert.deepEqual(wb.worksheets.map((w) => w.name), [SHEET.data, SHEET.lists, SHEET.guide]);
    const header = wb.getWorksheet(SHEET.data).getRow(1);
    COLUMNS[type].forEach((c, i) => assert.equal(columnKeyFor(type, cellText(header.getCell(i + 1).value)), c.key));

    const { rows } = await readStudentSheet(type, await filled(type, [row, {}, { ...row, name: "दुसरा विद्यार्थी", mobile: "9000000002" }]));
    assert.deepEqual(rows.map((r) => r.row), [2, 4]);
    assert.equal(rows[0].raw.name, row.name);
    assert.deepEqual(checkStudentRows(type, rows, INDEX, STATE).map((r) => r.errors), [[], []], type);
  }
});

test("an Excel date cell and a numeric mobile are read correctly", async () => {
  const buffer = await filled("school", [{ ...SCHOOL, dateOfBirth: new Date(Date.UTC(2013, 7, 15)), contactNumber: 9876543210 }]);
  const { rows } = await readStudentSheet("school", buffer);
  const [r] = checkStudentRows("school", rows, INDEX, STATE);
  assert.deepEqual(r.errors, []);
  assert.equal(r.data.dateOfBirth, "2013-08-15");
  assert.equal(r.data.contactNumber, "9876543210");
});

test("a sheet missing a required column is refused as a whole", async () => {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet("Sheet1").addRow(["Full Name", "Gender"]);
  await assert.rejects(readStudentSheet("school", Buffer.from(await wb.xlsx.writeBuffer())), /Required columns missing.*Varg \/ Location ID or Name/);
});

test("the error report lists failed and duplicate rows with their reasons", async () => {
  const body = reportSchema.parse({
    title: "School students",
    columns: [{ key: "name", label: "Full Name" }],
    rows: [
      { row: 2, values: { name: "ok" }, errors: [] },
      { row: 3, values: { name: "आरव" }, errors: [{ field: "name", kind: "duplicate", message: "Duplicate of row 2" }] },
      { row: 4, values: { name: "=cmd()" }, errors: [{ field: "name", message: "Full Name is required" }] },
    ],
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await buildErrorReport(body));
  const ws = wb.worksheets[0];
  assert.match(cellText(ws.getCell("A1").value), /2 rows not imported/);
  assert.equal(cellText(ws.getCell("B3").value), "Skipped (Duplicate)");
  assert.equal(cellText(ws.getCell("D3").value), "आरव");
  assert.equal(cellText(ws.getCell("B4").value), "Failed (Validation Error)");
  assert.equal(ws.getCell("D4").type, ExcelJS.ValueType.String, "never a formula");
});
