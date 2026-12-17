// Dashboard analytics: the filters, the adding up, the monthly series and the
// export files. The queries themselves are exercised against a database.
// Run with: npm test

import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import {
  parseAnalyticsFilters, levelOf, addApplication, sumInto, blank, monthSpan, addMonths,
  buildMonthly, buildAnalyticsCsv, buildAnalyticsWorkbook, filterSummary, METRICS, STATUS_NOTE,
} from "./analytics.report.js";

const fieldsOf = (fn) => {
  try { fn(); } catch (e) { return e.details.map((d) => d.field); }
  return [];
};

// ── filters ─────────────────────────────────────────────────────────────────

test("no filters means everything", () => {
  assert.deepEqual(parseAnalyticsFilters({}), {
    vibhagId: null, districtId: null, vargId: null, from: null, to: null, status: null,
  });
});

test("filters are read from the query string, empty values ignored", () => {
  assert.deepEqual(
    parseAnalyticsFilters({ vibhag_id: "2", district_id: "", varg_id: "17", from: "2026-04-01", to: "2026-04-30", status: "approved" }),
    { vibhagId: 2, districtId: null, vargId: 17, from: "2026-04-01", to: "2026-04-30", status: "approved" }
  );
});

test("bad filters are refused with the field named", () => {
  assert.deepEqual(fieldsOf(() => parseAnalyticsFilters({ from: "01-04-2026" })), ["from"]);
  assert.deepEqual(fieldsOf(() => parseAnalyticsFilters({ to: "2026-02-30" })), ["to"]);
  assert.deepEqual(fieldsOf(() => parseAnalyticsFilters({ from: "2026-05-01", to: "2026-04-01" })), ["to"]);
  assert.deepEqual(fieldsOf(() => parseAnalyticsFilters({ status: "actioned" })), ["status"]);
  assert.deepEqual(fieldsOf(() => parseAnalyticsFilters({ district_id: "abc" })), ["district_id"]);
  assert.deepEqual(fieldsOf(() => parseAnalyticsFilters({ varg_id: "-3" })), ["varg_id"]);
  // A repeated parameter arrives as an array.
  assert.deepEqual(fieldsOf(() => parseAnalyticsFilters({ from: ["2026-01-01", "2026-02-01"] })), ["from"]);
});

test("the breakdown goes division → district → varg", () => {
  assert.equal(levelOf({ vibhag: null, district: null }), "division");
  assert.equal(levelOf({ vibhag: { id: 1 }, district: null }), "district");
  assert.equal(levelOf({ vibhag: { id: 1 }, district: { id: 5 } }), "varg");
});

// ── adding up ───────────────────────────────────────────────────────────────

test("an application is counted by type and by status group", () => {
  const t = blank();
  addApplication(t, { form_type: "participant", status_group: "pending", n: 3 });
  addApplication(t, { form_type: "participant", status_group: "pending", n: 2, imported: true });
  addApplication(t, { form_type: "leader", status_group: "approved", n: 2 });
  addApplication(t, { form_type: "organizer", status_group: "rejected", n: 1 });
  assert.equal(t.applications, 8);
  assert.deepEqual([t.pending, t.approved, t.rejected], [5, 2, 1]);
  assert.deepEqual([t.registrations_participant, t.registrations_leader, t.registrations_organizer], [5, 2, 1]);
  // Only student registrations count as students, imported ones included.
  assert.equal(t.students_registered, 5);
  assert.equal(t.students_imported, 2);
  assert.equal(t.students, 5);
});

test("sums add every metric", () => {
  const a = blank(); a.vargs = 2; a.students = 5;
  const b = blank(); b.vargs = 1; b.activities_completed = 4;
  const total = sumInto(sumInto(blank(), a), b);
  assert.equal(total.vargs, 3);
  assert.equal(total.students, 5);
  assert.equal(total.activities_completed, 4);
  assert.equal(Object.keys(total).length, METRICS.length);
});

// ── months ──────────────────────────────────────────────────────────────────

test("months step across a year end", () => {
  assert.deepEqual(monthSpan("2025-11", "2026-02"), ["2025-11", "2025-12", "2026-01", "2026-02"]);
  assert.deepEqual(monthSpan("2026-03", "2026-02"), []);
  assert.equal(addMonths("2026-01", -1), "2025-12");
  assert.equal(addMonths("2026-12", -11), "2026-01");
  assert.equal(addMonths("2026-12", 1), "2027-01");
});

test("without a date range the months run a year back, gaps filled", () => {
  const now = new Date("2026-12-16T10:00:00+05:30");
  const rows = [
    { month: "2026-10", form_type: "participant", status_group: "pending", n: 2 },
    { month: "2026-10", form_type: "organizer", status_group: "approved", n: 1 },
  ];
  const months = buildMonthly(rows, {}, now);
  assert.equal(months.length, 12);
  assert.equal(months[0].month, "2026-01");
  assert.equal(months.at(-1).month, "2026-12");
  const oct = months.find((m) => m.month === "2026-10");
  assert.deepEqual(oct, { month: "2026-10", participant: 2, leader: 0, organizer: 1, total: 3, pending: 2, approved: 1, rejected: 0 });
  assert.equal(months.find((m) => m.month === "2026-11").total, 0);
});

test("older registrations stretch the months back", () => {
  const now = new Date("2026-12-16T10:00:00+05:30");
  const months = buildMonthly([{ month: "2024-06", form_type: "leader", status_group: "rejected", n: 1 }], {}, now);
  assert.equal(months[0].month, "2024-06");
  assert.equal(months.at(-1).month, "2026-12");
});

test("a date range sets the months exactly", () => {
  const months = buildMonthly([], { from: "2026-04-10", to: "2026-06-02" }, new Date("2026-12-16T10:00:00+05:30"));
  assert.deepEqual(months.map((m) => m.month), ["2026-04", "2026-05", "2026-06"]);
  // Only an end date: the twelve months up to it.
  const upTo = buildMonthly([], { to: "2025-03-31" }, new Date("2026-12-16T10:00:00+05:30"));
  assert.equal(upTo[0].month, "2024-04");
  assert.equal(upTo.at(-1).month, "2025-03");
});

test("this month is the Indian calendar month", () => {
  // 31 Dec 2026, 20:00 UTC is already 1 Jan 2027 in India.
  const months = buildMonthly([], {}, new Date("2026-12-31T20:00:00Z"));
  assert.equal(months.at(-1).month, "2027-01");
});

// ── export ──────────────────────────────────────────────────────────────────

const sample = () => {
  const row = (over) => ({ ...blank(), ...over });
  return {
    level: "district",
    filters: { from: "2026-04-01", to: null, status: "pending" },
    place: { vibhag: { id: 1, name_mr: "कोकण", name_en: "Konkan" }, district: null, varg: null },
    totals: row({ vargs: 3, active_vargs: 2, students: 9, applications: 4, pending: 4 }),
    unplaced: null,
    unlinked: null,
    breakdown: [
      { id: 5, name_mr: "रायगड", name_en: "Raigad", ...row({ vargs: 2, active_vargs: 2, students: 9, applications: 4, pending: 4 }) },
      { id: 6, name_mr: "=HYPERLINK(\"x\")", name_en: "", ...row({ vargs: 1 }) },
    ],
    monthly: [{ month: "2026-04", participant: 3, leader: 1, organizer: 0, total: 4, pending: 4, approved: 0, rejected: 0 }],
  };
};

test("the filters are written out in words", () => {
  assert.deepEqual(filterSummary(sample()), [
    ["Division", "कोकण (Konkan)"],
    ["District", "All districts"],
    ["Varg", "All vargs"],
    ["Date range", "2026-04-01 to today"],
    ["Application status", "Pending"],
  ]);
});

test("the breakdown CSV has a total row and cannot run a formula", () => {
  const csv = buildAnalyticsCsv(sample(), "breakdown");
  assert.ok(csv.startsWith("﻿District,Amrut Vargs,Active vargs,Students"));
  const lines = csv.replace(/\r\n$/, "").split("\r\n");
  assert.equal(lines.length, 4);
  assert.ok(lines[1].startsWith("रायगड (Raigad),2,2,9,"));
  assert.ok(lines[2].startsWith(`"'=HYPERLINK(""x"")",1,`));
  assert.ok(lines[3].startsWith("Total,3,2,9,"));
});

test("the monthly CSV lists each month by type and status", () => {
  const csv = buildAnalyticsCsv(sample(), "monthly");
  assert.deepEqual(csv.replace(/\r\n$/, "").split("\r\n"), [
    "﻿Month,Students,Varg Pramukh,Organisers,Total,Pending,Approved,Rejected",
    "2026-04,3,1,0,4,4,0,0",
  ]);
});

test("the Excel report has the summary, the breakdown and the months", async () => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await buildAnalyticsWorkbook(sample(), new Date("2026-12-16T10:00:00+05:30")));
  assert.deepEqual(wb.worksheets.map((s) => s.name), ["Summary", "District-wise", "Monthly registrations"]);
  const summary = wb.getWorksheet("Summary");
  const values = [];
  summary.eachRow((r) => values.push(r.values.slice(1)));
  assert.ok(values.some((v) => v[0] === "Total Amrut Vargs" && v[1] === 3));
  assert.ok(values.some((v) => v[0] === "Application status" && v[1] === STATUS_NOTE));
  const district = wb.getWorksheet("District-wise");
  assert.equal(district.rowCount, 4);
  assert.equal(district.getRow(4).getCell(1).value, "Total");
  // Text that looks like a formula stays text.
  assert.equal(district.getRow(3).getCell(1).value, "=HYPERLINK(\"x\")");
  assert.equal(district.getRow(3).getCell(1).formula, undefined);
  assert.equal(wb.getWorksheet("Monthly registrations").getRow(2).getCell(5).value, 4);
});

test("the varg view lists each varg's details and what is not linked to one", () => {
  const data = sample();
  data.level = "varg";
  data.breakdown = [{ id: 9, school_name: "शाळा", varg_name: "वर्ग अ", location_name: "हॉल", coordinator_name: "सुनीता", is_active: true, ...blank(), students: 4 }];
  data.unlinked = { ...blank(), applications: 2 };
  const lines = buildAnalyticsCsv(data, "breakdown").replace(/\r\n$/, "").split("\r\n");
  assert.ok(lines[0].startsWith("﻿Varg,Varg name,Location,Coordinator,Active,Amrut Vargs"));
  assert.ok(lines[1].startsWith("शाळा,वर्ग अ,हॉल,सुनीता,Yes,0,0,4,"));
  assert.ok(lines[2].startsWith("Not linked to a varg,,,,,0,0,0,0,0,2,"));
});
