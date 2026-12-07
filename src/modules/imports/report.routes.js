import { Router } from "express";
import { requireStaff } from "../../middleware/auth.js";
import { asyncHandler, validation } from "../../lib/errors.js";
import { reportSchema, buildErrorReport } from "./report.js";

// POST /admin/import-report.xlsx — the error / skipped rows report of an
// Excel import, from the import result the panel holds. Writes nothing.
const router = Router();
router.use(requireStaff);

router.post("/", asyncHandler(async (req, res) => {
  const parsed = reportSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    throw validation(parsed.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })));
  }
  const buffer = await buildErrorReport(parsed.data);
  res.set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.set("Content-Disposition", 'attachment; filename="import-error-report.xlsx"');
  res.set("Cache-Control", "no-store");
  return res.send(buffer);
}));

export default router;
