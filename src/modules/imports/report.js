import ExcelJS from "exceljs";
import { z } from "zod";

// The "Error / Skipped Rows" report every Excel import offers: one row per
// sheet row that was not imported, with its values and the exact reasons.
// Built from the import's own row-by-row result, which the admin panel sends
// back, so the report is always the one the officer is looking at.

const MAX_ROWS = 1000;
const text = (max) => z.union([z.string(), z.number(), z.null()]).optional()
  .transform((v) => (v == null ? "" : String(v).slice(0, max)));

export const reportSchema = z.object({
  title: z.string().trim().max(120).optional().default("Import report"),
  columns: z.array(z.object({ key: z.string().max(60), label: z.string().max(120) })).min(1).max(40),
  rows: z.array(z.object({
    row: z.coerce.number().int().min(1),
    values: z.record(text(4000)).optional().default({}),
    errors: z.array(z.object({
      field: z.string().max(60).optional().default(""),
      message: z.string().max(1000),
      kind: z.string().max(30).optional(),
    })).max(60).default([]),
  })).max(MAX_ROWS),
});

const BRAND = "FFC56026";
const thin = { style: "thin", color: { argb: "FFCFD9E8" } };
const BORDER = { top: thin, left: thin, bottom: thin, right: thin };

export const isDuplicate = (r) => r.errors.length > 0 && r.errors.every((e) => e.kind === "duplicate");

/** The report as an .xlsx Buffer, for a parsed reportSchema body. */
export async function buildErrorReport({ title, columns, rows }) {
  const label = (field) => columns.find((c) => c.key === field)?.label ?? field;
  const failed = rows.filter((r) => r.errors.length);

  const wb = new ExcelJS.Workbook();
  wb.creator = "Amrut Varg CMS";
  wb.created = new Date();
  const ws = wb.addWorksheet("Error Report", { views: [{ state: "frozen", ySplit: 2 }] });

  const headers = ["Sheet Row", "Outcome", "Reason(s)", ...columns.map((c) => c.label)];
  ws.columns = [{ width: 10 }, { width: 24 }, { width: 70 }, ...columns.map(() => ({ width: 22 }))];

  const titleRow = ws.addRow([`${title} — ${failed.length} row${failed.length === 1 ? "" : "s"} not imported`]);
  titleRow.font = { bold: true, size: 13, color: { argb: BRAND } };

  const head = ws.addRow(headers);
  head.font = { bold: true, color: { argb: "FFFFFFFF" } };
  head.alignment = { vertical: "middle", wrapText: true };
  head.eachCell((cell) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: BRAND } };
    cell.border = BORDER;
  });

  for (const r of failed) {
    const duplicate = isDuplicate(r);
    // Every value is written as a string cell, so nothing in a name can be
    // read as a formula when the report is opened.
    const line = ws.addRow([
      r.row,
      duplicate ? "Skipped (Duplicate)" : "Failed (Validation Error)",
      r.errors.map((e) => (e.field ? `${label(e.field)}: ${e.message}` : e.message)).join("\n"),
      ...columns.map((c) => String(r.values?.[c.key] ?? "")),
    ]);
    line.alignment = { vertical: "top", wrapText: true };
    line.getCell(2).font = { bold: true, color: { argb: duplicate ? "FFB45309" : "FFDC2626" } };
    line.eachCell((cell) => { cell.border = BORDER; });
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
