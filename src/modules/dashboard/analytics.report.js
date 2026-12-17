import { z } from "zod";
import ExcelJS from "exceljs";
import { validation } from "../../lib/errors.js";
import { toCsv } from "../varg-activities/activities.schema.js";

// Dashboard analytics: one filtered, scoped read of the Amrut Varg figures.
//
// Filters: division, district, varg, a date range and an application status.
// The caller's jurisdiction always wins: a division manager is held to their
// division and a district manager to their district, whatever they ask for.
//
// What each figure counts:
//
//   Amrut Vargs        varg listings (not deleted) created in the date range;
//                      "active" = switched on and published
//   Students           student registrations (participant forms, whether
//                      filled in online or bulk-imported in Form Submissions)
//                      plus the students on the vargs' rosters (bulk upload)
//   Applications       every website registration: students, Varg Pramukhs
//                      and organisers. There is no approve / reject step, so
//                      the existing statuses are read as
//                        Pending  = New + Reviewed
//                        Approved = Actioned
//                        Rejected = Archived
//   Completed          activity reports that carry their photographs; a
//   activities         report still waiting for photographs is counted apart
//
// The date range is matched against the day (Indian time) each record was
// created or submitted. The application status filter narrows the
// applications and the online registrations; roster students carry no status,
// so they drop out while a status is chosen, and vargs and activities are not
// affected by it.
//
// Every figure is counted per district (and per varg, in the varg view) and
// then added up, so the tiles, the charts and the export always agree.
//
// This file holds the parts that need no database: the filters, the adding
// up, the monthly series and the export files. analytics.js runs the queries.

export const STATUS_GROUPS = {
  pending: { label: "Pending", statuses: ["new", "reviewed"] },
  approved: { label: "Approved", statuses: ["actioned"] },
  rejected: { label: "Rejected", statuses: ["archived"] },
};
export const STATUS_NOTE = "Pending = New + Reviewed · Approved = Actioned · Rejected = Archived";

export const IST = "Asia/Kolkata";
const MAX_MONTHS = 120;

export const METRICS = [
  "vargs", "active_vargs",
  "students", "students_registered", "students_imported", "students_roster",
  "applications", "pending", "approved", "rejected",
  "registrations_participant", "registrations_leader", "registrations_organizer",
  "activities_completed", "activities_awaiting",
];

export const blank = () => Object.fromEntries(METRICS.map((k) => [k, 0]));

// ── Filters ────────────────────────────────────────────────────────────────

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const realDate = (s) => {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
const empty = (v) => (v === "" || v == null ? undefined : v);
const idParam = z.preprocess(empty, z.coerce.number().int().positive().max(2147483647).optional());
const dateParam = z.preprocess(
  empty,
  z.string().regex(ISO_DATE, "Use the format YYYY-MM-DD").refine(realDate, "That is not a real date").optional()
);

const filterSchema = z.object({
  vibhag_id: idParam,
  district_id: idParam,
  varg_id: idParam,
  from: dateParam,
  to: dateParam,
  status: z.preprocess(empty, z.enum(["pending", "approved", "rejected"]).optional()),
}).refine((f) => !f.from || !f.to || f.from <= f.to, {
  message: "The start date is after the end date",
  path: ["to"],
});

export function parseAnalyticsFilters(q = {}) {
  const parsed = filterSchema.safeParse(q);
  if (!parsed.success) {
    // One message per filter: "01-04-2026" fails both the format and the
    // real-date check, and the first says what to fix.
    const byField = new Map();
    for (const i of parsed.error.issues) {
      const field = i.path.join(".") || "filters";
      if (!byField.has(field)) byField.set(field, { field, message: i.message });
    }
    throw validation([...byField.values()]);
  }
  const f = parsed.data;
  return {
    vibhagId: f.vibhag_id ?? null,
    districtId: f.district_id ?? null,
    vargId: f.varg_id ?? null,
    from: f.from ?? null,
    to: f.to ?? null,
    status: f.status ?? null,
  };
}

export function levelOf(place) {
  if (place.district) return "varg";
  if (place.vibhag) return "district";
  return "division";
}

// ── Adding up ──────────────────────────────────────────────────────────────

export function addApplication(target, row) {
  const n = Number(row.n) || 0;
  target.applications += n;
  if (row.status_group in STATUS_GROUPS) target[row.status_group] += n;
  const type = `registrations_${row.form_type}`;
  if (type in target) target[type] += n;
  if (row.form_type === "participant") {
    target.students_registered += n;
    // Entered through the Form Submissions Excel import rather than a form.
    if (row.imported) target.students_imported += n;
    target.students += n;
  }
}

export function sumInto(target, source) {
  METRICS.forEach((k) => { target[k] += Number(source[k]) || 0; });
  return target;
}

// Months from `from` to `to` (YYYY-MM), inclusive, at most MAX_MONTHS of them
// (the latest ones).
export function monthSpan(from, to) {
  const out = [];
  let [y, m] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return out.slice(-MAX_MONTHS);
}

// "YYYY-MM" moved by `delta` months.
export function addMonths(month, delta) {
  const [y, m] = month.split("-").map(Number);
  const i = y * 12 + (m - 1) + delta;
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`;
}

function istMonth(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: IST, year: "numeric", month: "2-digit" }).format(date);
}

// One row per month with the registrations by type and status. The months run
// over the chosen date range, or else from the first registration (or a year
// back, whichever is earlier) to this month, with empty months filled in.
export function buildMonthly(rows, f, now = new Date()) {
  const byMonth = new Map();
  const at = (month) => {
    if (!byMonth.has(month)) {
      byMonth.set(month, { month, participant: 0, leader: 0, organizer: 0, total: 0, pending: 0, approved: 0, rejected: 0 });
    }
    return byMonth.get(month);
  };
  for (const r of rows) {
    const m = at(r.month);
    const n = Number(r.n) || 0;
    if (r.form_type in m) m[r.form_type] += n;
    if (r.status_group in STATUS_GROUPS) m[r.status_group] += n;
    m.total += n;
  }
  const seen = [...byMonth.keys()].sort();
  const end = f.to ? f.to.slice(0, 7) : [seen.at(-1), istMonth(now)].filter(Boolean).sort().at(-1);
  const start = f.from ? f.from.slice(0, 7) : [seen[0], addMonths(end, -11)].filter(Boolean).sort()[0];
  return monthSpan(start, end).map((month) => byMonth.get(month) ?? at(month));
}

// ── Export ─────────────────────────────────────────────────────────────────

const LEVEL_LABEL = { division: "Division", district: "District", varg: "Varg" };
const STATUS_LABEL = { pending: "Pending", approved: "Approved", rejected: "Rejected" };

const placeName = (p) => (p ? (p.name_en ? `${p.name_mr} (${p.name_en})` : p.name_mr) : "");

export const KPI_ROWS = [
  ["Total Amrut Vargs", "vargs"],
  ["Active Amrut Vargs", "active_vargs"],
  ["Total students", "students"],
  ["   registered (student registration forms)", "students_registered"],
  ["      of which bulk-imported", "students_imported"],
  ["   on varg rosters (bulk upload)", "students_roster"],
  ["Applications", "applications"],
  ["   Pending (New + Reviewed)", "pending"],
  ["   Approved (Actioned)", "approved"],
  ["   Rejected (Archived)", "rejected"],
  ["Student registrations", "registrations_participant"],
  ["Varg Pramukh registrations", "registrations_leader"],
  ["Organiser registrations", "registrations_organizer"],
  ["Completed activities", "activities_completed"],
  ["Activities awaiting photographs", "activities_awaiting"],
];

const BREAKDOWN_COLUMNS = [
  ["Amrut Vargs", "vargs"],
  ["Active vargs", "active_vargs"],
  ["Students", "students"],
  ["Students (registered)", "students_registered"],
  ["Students (roster)", "students_roster"],
  ["Applications", "applications"],
  ["Pending", "pending"],
  ["Approved", "approved"],
  ["Rejected", "rejected"],
  ["Completed activities", "activities_completed"],
  ["Awaiting photographs", "activities_awaiting"],
];

const MONTHLY_COLUMNS = [
  ["Month", "month"],
  ["Students", "participant"],
  ["Varg Pramukh", "leader"],
  ["Organisers", "organizer"],
  ["Total", "total"],
  ["Pending", "pending"],
  ["Approved", "approved"],
  ["Rejected", "rejected"],
];

export function filterSummary(data) {
  const f = data.filters;
  const range = f.from || f.to ? `${f.from ?? "the start"} to ${f.to ?? "today"}` : "All dates";
  return [
    ["Division", placeName(data.place.vibhag) || "All divisions"],
    ["District", placeName(data.place.district) || "All districts"],
    ["Varg", data.place.varg ? [data.place.varg.school_name, data.place.varg.varg_name].filter(Boolean).join(" — ") : "All vargs"],
    ["Date range", range],
    ["Application status", f.status ? STATUS_LABEL[f.status] : "All statuses"],
  ];
}

function breakdownTable(data) {
  const vargView = data.level === "varg";
  const header = [
    LEVEL_LABEL[data.level],
    ...(vargView ? ["Varg name", "Location", "Coordinator", "Active"] : []),
    ...BREAKDOWN_COLUMNS.map(([label]) => label),
  ];
  const line = (name, row, extra) => [
    name,
    ...(vargView ? extra : []),
    ...BREAKDOWN_COLUMNS.map(([, key]) => Number(row[key]) || 0),
  ];
  const rows = data.breakdown.map((r) => line(
    vargView ? r.school_name : placeName(r),
    r,
    [r.varg_name, r.location_name, r.coordinator_name, r.is_active ? "Yes" : "No"]
  ));
  if (data.unlinked) rows.push(line("Not linked to a varg", data.unlinked, ["", "", "", ""]));
  if (data.unplaced) rows.push(line("District not known", data.unplaced, ["", "", "", ""]));
  rows.push(line("Total", data.totals, ["", "", "", ""]));
  return { header, rows };
}

function monthlyTable(data) {
  return {
    header: MONTHLY_COLUMNS.map(([label]) => label),
    rows: data.monthly.map((m) => MONTHLY_COLUMNS.map(([, key]) => m[key])),
  };
}

export function buildAnalyticsCsv(data, part) {
  const { header, rows } = part === "monthly" ? monthlyTable(data) : breakdownTable(data);
  return `﻿${toCsv(header, rows)}\r\n`;
}

function styleHeader(row) {
  row.font = { bold: true, color: { argb: "FFFFFFFF" } };
  row.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF853F15" } };
  row.alignment = { vertical: "middle" };
}

export async function buildAnalyticsWorkbook(data, now = new Date()) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Amrut Varg CMS";
  wb.created = now;

  const summary = wb.addWorksheet("Summary");
  summary.columns = [{ width: 36 }, { width: 48 }];
  summary.addRow(["Amrut Varg dashboard report"]).font = { bold: true, size: 14 };
  summary.addRow([
    "Generated",
    new Intl.DateTimeFormat("en-IN", { timeZone: IST, dateStyle: "medium", timeStyle: "short" }).format(now),
  ]);
  summary.addRow([]);
  styleHeader(summary.addRow(["Filter", "Value"]));
  filterSummary(data).forEach((r) => summary.addRow(r));
  summary.addRow([]);
  styleHeader(summary.addRow(["Figure", "Count"]));
  KPI_ROWS.forEach(([label, key]) => summary.addRow([label, Number(data.totals[key]) || 0]));
  summary.addRow([]);
  summary.addRow(["Application status", STATUS_NOTE]);
  summary.addRow(["Date range", "Matched against the day each record was created or submitted"]);

  const breakdown = breakdownTable(data);
  const bSheet = wb.addWorksheet(`${LEVEL_LABEL[data.level]}-wise`);
  bSheet.columns = breakdown.header.map((h, i) => ({ width: i === 0 ? 36 : Math.max(12, h.length + 2) }));
  styleHeader(bSheet.addRow(breakdown.header));
  breakdown.rows.forEach((r) => bSheet.addRow(r));
  bSheet.lastRow.font = { bold: true };
  bSheet.views = [{ state: "frozen", ySplit: 1 }];

  const monthly = monthlyTable(data);
  const mSheet = wb.addWorksheet("Monthly registrations");
  mSheet.columns = monthly.header.map((h) => ({ width: Math.max(12, h.length + 2) }));
  styleHeader(mSheet.addRow(monthly.header));
  monthly.rows.forEach((r) => mSheet.addRow(r));
  mSheet.views = [{ state: "frozen", ySplit: 1 }];

  return Buffer.from(await wb.xlsx.writeBuffer());
}
