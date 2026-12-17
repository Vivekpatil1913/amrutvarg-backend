import { Router } from "express";
import { z } from "zod";
import path from "path";
import { unlink } from "fs/promises";
import { query, queryOne } from "../../db/pool.js";
import { requireStaff } from "../../middleware/auth.js";
import { uploadVargPhotos, hasAllowedImageSignature, VARG_PHOTO } from "../../middleware/upload.js";
import { env } from "../../config/env.js";
import {
  asyncHandler, notFound, success, paginated, validation, conflict,
} from "../../lib/errors.js";
import { scopeSql, assertInScope } from "../../lib/scope.js";
import { audit } from "../../lib/audit.js";
import { validateGeo, resolveDistrictTaluka } from "../masters/geo.validate.js";
import { vargSchema, readVargBody } from "./vargs.schema.js";

const router = Router();

// Field rules live in vargs.schema.js; the relationship checks below need
// the masters and so stay here.
const schema = vargSchema;

const issuesOf = (error) => error.issues.map((i) => ({ field: i.path.join("."), message: i.message }));

// ── Photographs ──────────────────────────────────────────────────────────────
//
// Stored like an activity's: a JSON list of { url, originalName, mimeType,
// size } on the row, the files themselves under uploads/vargs.

const PHOTO_PREFIX = "/uploads/vargs/";

const discard = (files) => Promise.all(files.map((f) => unlink(f.path).catch(() => {})));

const toPhoto = (f) => ({
  url: `${PHOTO_PREFIX}${f.filename}`,
  originalName: f.originalname,
  mimeType: f.mimetype,
  size: f.size,
});

// The declared type got the file through multer; its own bytes decide.
async function signatureIssues(files) {
  const issues = [];
  for (const f of files) {
    if (!(await hasAllowedImageSignature(f.path, { allowGif: false, expectedMime: f.mimetype }))) {
      issues.push({ field: "photos", message: `${f.originalname} is not a valid JPG or PNG image` });
    }
  }
  return issues;
}

function countIssues(total) {
  if (total < VARG_PHOTO.min) return [{ field: "photos", message: "Upload at least one photo" }];
  if (total > VARG_PHOTO.max) return [{ field: "photos", message: `A varg can have at most ${VARG_PHOTO.max} photos` }];
  return [];
}

// Removes the files of photographs an edit took off the record. Only ever a
// file this module wrote (the URL is checked, and the name reduced to its
// basename), and never fatal: a file left behind costs disk, not correctness.
function removePhotoFiles(photos) {
  for (const p of photos) {
    if (typeof p?.url !== "string" || !p.url.startsWith(PHOTO_PREFIX)) continue;
    unlink(path.join(env.upload.dir, "vargs", path.basename(p.url))).catch(() => {});
  }
}

// ── Public ──────────────────────────────────────────────────────────────────

router.get(
  "/public",
  asyncHandler(async (req, res) => {
    const search = (req.query.search || "").trim();
    const district = req.query.district || "";
    const vibhag = req.query.vibhag || "";

    // Moderation takes a listing down by moving it out of PUBLISHED; the
    // public list shows nothing else.
    const conditions = ["is_active = TRUE", "status = 'PUBLISHED'", "deleted_at IS NULL"];
    const params = [];

    if (search) {
      params.push(`%${search}%`);
      conditions.push(
        `(school_name ILIKE $${params.length} OR varg_name ILIKE $${params.length} OR district_mr ILIKE $${params.length})`
      );
    }
    if (district) {
      params.push(district);
      conditions.push(`district_mr = $${params.length}`);
    }
    // Filtering by id is exact where filtering by name depends on spelling.
    // Offered alongside the name filter rather than replacing it, because the
    // site's existing links carry names.
    const districtId = Number(req.query.district_id);
    if (Number.isSafeInteger(districtId) && districtId > 0) {
      params.push(districtId);
      conditions.push(`district_id = $${params.length}`);
    }
    if (vibhag) {
      params.push(vibhag);
      conditions.push(`vibhag_mr = $${params.length}`);
    }

    const rows = await query(
      `SELECT id, vibhag_mr, vibhag_en, district_mr, district_en, district_id,
              taluka, taluka_id, village,
              school_name, varg_name, coordinator_name, enrollment_count, display_order,
              resource_url
       FROM vargs WHERE ${conditions.join(" AND ")}
       ORDER BY vibhag_mr, district_mr, school_name`,
      params
    );
    return success(res, rows);
  })
);

// ── Admin ────────────────────────────────────────────────────────────────────
//
// Open to all three tiers, each confined to its own jurisdiction by the
// record's district_id. A record whose district was never resolved to a
// master (district_id NULL) is therefore visible at state level only.

const STATUSES = ["PUBLISHED", "UNPUBLISHED", "FLAGGED"];

router.get(
  "/",
  requireStaff,
  asyncHandler(async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page || "1"));
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.limit || "25")));
    const search = (req.query.search || "").trim();
    const district = req.query.district || "";
    const vibhag = req.query.vibhag || "";
    const trash = req.query.trash === "true";
    const offset = (page - 1) * pageSize;

    const conditions = [trash ? "deleted_at IS NOT NULL" : "deleted_at IS NULL"];
    const params = [];
    conditions.push(scopeSql(req.user, { district: "district_id" }, params));

    if (STATUSES.includes(req.query.status)) {
      params.push(req.query.status);
      conditions.push(`status = $${params.length}`);
    }
    // Bulk Imported (created by an Excel import) vs Manual Entry.
    if (req.query.entry_source === "imported") conditions.push("is_imported = TRUE");
    if (req.query.entry_source === "manual") conditions.push("is_imported = FALSE");
    if (["organizer", "admin", "activity"].includes(req.query.source)) {
      params.push(req.query.source);
      conditions.push(`source = $${params.length}`);
    }
    if (search) {
      params.push(`%${search}%`);
      conditions.push(
        `(school_name ILIKE $${params.length} OR location_name ILIKE $${params.length} OR varg_name ILIKE $${params.length} OR district_mr ILIKE $${params.length})`
      );
    }
    if (district) {
      params.push(district);
      conditions.push(`district_mr = $${params.length}`);
    }
    if (vibhag) {
      params.push(vibhag);
      conditions.push(`vibhag_mr = $${params.length}`);
    }

    const where = `WHERE ${conditions.join(" AND ")}`;
    const [{ count }] = await query(
      `SELECT COUNT(*) AS count FROM vargs ${where}`, params
    );

    params.push(pageSize, offset);
    const rows = await query(
      `SELECT * FROM vargs ${where}
       ORDER BY (status = 'FLAGGED') DESC, vibhag_mr, district_mr, school_name
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return paginated(res, rows, parseInt(count), page, pageSize);
  })
);

// Loads a record and checks it is inside the caller's jurisdiction.
async function loadInScope(req, { trashed = false } = {}) {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) throw validation([{ field: "id", message: "A positive record ID is required" }]);
  const row = await queryOne(
    `SELECT * FROM vargs WHERE id = $1 AND deleted_at IS ${trashed ? "NOT NULL" : "NULL"}`,
    [id]
  );
  if (!row) throw notFound("Varg");
  await assertInScope(req.user, { districtId: row.district_id });
  return row;
}

router.get(
  "/:id",
  requireStaff,
  asyncHandler(async (req, res) => {
    return success(res, await loadInScope(req));
  })
);

// Validates a submitted school location and returns the values to persist.
//
// Shared by create and update so the two cannot drift. Where ids are supplied
// they win: the district and taluka NAMES written to the row are read back off
// the resolved master rows rather than taken from the request, which is what
// guarantees a record's name and its id always describe the same place.
async function resolveLocation(d) {
  const { issues, district, taluka } = await resolveDistrictTaluka(
    {
      districtId: d.district_id,
      districtName: d.district_mr,
      talukaId: d.taluka_id,
      talukaName: d.taluka,
    },
    { district: "district_mr", taluka: "taluka" }
  );
  if (issues.length) throw validation(issues);

  const values = {
    district_mr: district ? district.name_mr : d.district_mr,
    district_en: district ? district.name_en || d.district_en : d.district_en,
    district_id: district?.id ?? null,
    taluka: taluka ? taluka.name_mr : d.taluka,
    taluka_id: taluka?.id ?? null,
  };

  // The name-level checks still run: they cover the vibhag, which has no id
  // field on this record, and they report a district name that matches no
  // master at all.
  const geoIssues = await validateGeo(
    { vibhag: d.vibhag_mr, district: values.district_mr, taluka: values.taluka },
    { vibhag: "vibhag_mr", district: "district_mr", taluka: "taluka" }
  );
  if (geoIssues.length) throw validation(geoIssues);

  return values;
}

// Create. The admin form sends multipart/form-data (see readVargBody) with one
// to three photographs; a varg cannot be created without one.
router.post(
  "/",
  requireStaff,
  uploadVargPhotos,
  asyncHandler(async (req, res) => {
    const files = req.files ?? [];
    let d;
    let loc;
    try {
      const { fields, issues } = readVargBody(req.body);
      const parsed = schema.safeParse(fields);
      if (!parsed.success) issues.push(...issuesOf(parsed.error));
      // Every problem at once, fields and photographs alike, so the form can
      // mark them all in one round trip.
      issues.push(...countIssues(files.length), ...(await signatureIssues(files)));
      if (issues.length) throw validation(issues);
      d = parsed.data;
      loc = await resolveLocation(d);
      await assertInScope(req.user, { districtId: loc.district_id }, "You can only add Amrut Vargs in your own jurisdiction");
    } catch (err) {
      await discard(files);
      throw err;
    }

    const photos = files.map(toPhoto);
    let row;
    try {
      [row] = await query(
        `INSERT INTO vargs
           (vibhag_mr, vibhag_en, district_mr, district_en, district_id,
            taluka, taluka_id, village,
            school_name, location_name, varg_name, coordinator_name, coordinator_mobile,
            enrollment_count, is_active, display_order, resource_url, status, photos)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb) RETURNING *`,
        [d.vibhag_mr, d.vibhag_en, loc.district_mr, loc.district_en, loc.district_id,
         loc.taluka, loc.taluka_id, d.village || null,
         d.school_name, d.location_name, d.varg_name, d.coordinator_name, d.coordinator_mobile,
         d.enrollment_count, d.is_active, d.display_order, d.resource_url || null,
         d.is_active ? "PUBLISHED" : "UNPUBLISHED", JSON.stringify(photos)]
      );
    } catch (err) {
      await discard(files);
      throw err;
    }
    await audit(req, "varg.create", "varg", row.id, { school: row.school_name, district: row.district_mr, photos: photos.length });
    return success(res, row, 201);
  })
);

// Update. From the form (multipart, with `keep_photos`), the photographs are
// replaced by the kept ones plus any new uploads, and the result must still
// hold one to three. From a plain JSON body that does not mention them (the
// list page's Active toggle) they are left exactly as they are — so switching
// an older listing that has no photographs on or off keeps working.
router.put(
  "/:id",
  requireStaff,
  uploadVargPhotos,
  asyncHandler(async (req, res) => {
    const files = req.files ?? [];
    let existing;
    let d;
    let loc;
    let held = [];
    let photos = null; // null: leave the column alone
    let removed = [];
    try {
      existing = await loadInScope(req);
      held = Array.isArray(existing.photos) ? existing.photos : [];

      const { fields, keep, issues } = readVargBody(req.body);
      const parsed = schema.safeParse(fields);
      if (!parsed.success) issues.push(...issuesOf(parsed.error));

      if (keep !== null || files.length) {
        // Only photographs the record already holds can be kept: a URL the
        // client made up matches nothing and is dropped.
        const kept = keep === null ? held : held.filter((p) => keep.includes(p.url));
        photos = [...kept, ...files.map(toPhoto)];
        removed = held.filter((p) => !kept.includes(p));
        issues.push(...countIssues(photos.length), ...(await signatureIssues(files)));
      }
      if (issues.length) throw validation(issues);
      d = parsed.data;
      loc = await resolveLocation(d);
      // Moving a record is checked at both ends: a district manager can neither
      // take one out of their district nor bring one in from elsewhere.
      await assertInScope(req.user, { districtId: loc.district_id }, "You can only move an Amrut Varg within your own jurisdiction");
    } catch (err) {
      await discard(files);
      throw err;
    }

    // The active switch and the moderation status are one decision. A flagged
    // listing switched off stays FLAGGED, so the reason is not lost.
    const status = d.is_active ? "PUBLISHED" : existing.status === "FLAGGED" ? "FLAGGED" : "UNPUBLISHED";

    let row;
    try {
      // When the photographs change, the row must still hold the ones this
      // request was checked against: two editors at once cannot each keep a
      // photograph the other removed (and whose file is then deleted).
      [row] = await query(
        `UPDATE vargs SET
           vibhag_mr=$1, vibhag_en=$2, district_mr=$3, district_en=$4, district_id=$5,
           taluka=$6, taluka_id=$7, village=$8,
           school_name=$9, location_name=$10, varg_name=$11,
           coordinator_name=$12, coordinator_mobile=$13,
           enrollment_count=$14, is_active=$15, display_order=$16,
           resource_url=$17, status=$18,
           photos=COALESCE($19::jsonb, photos), updated_at=NOW()
         WHERE id=$20 AND ($19::jsonb IS NULL OR photos = $21::jsonb)
         RETURNING *`,
        [d.vibhag_mr, d.vibhag_en, loc.district_mr, loc.district_en, loc.district_id,
         loc.taluka, loc.taluka_id, d.village || null,
         d.school_name, d.location_name, d.varg_name,
         d.coordinator_name, d.coordinator_mobile,
         d.enrollment_count, d.is_active, d.display_order,
         d.resource_url || null, status,
         photos === null ? null : JSON.stringify(photos), existing.id, JSON.stringify(held)]
      );
      if (!row) throw conflict("This varg's photos were changed by someone else while you were editing. Reload the page and try again.", "photos");
    } catch (err) {
      await discard(files);
      throw err;
    }
    removePhotoFiles(removed);
    await audit(req, "varg.update", "varg", row.id, {
      school: row.school_name, status: row.status,
      ...(photos === null ? {} : { photos: photos.length, photos_removed: removed.length, photos_added: files.length }),
    });
    return success(res, row);
  })
);

router.delete(
  "/:id",
  requireStaff,
  asyncHandler(async (req, res) => {
    const existing = await loadInScope(req);
    const [row] = await query(
      `UPDATE vargs SET deleted_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND deleted_at IS NULL RETURNING id`,
      [existing.id]
    );
    if (!row) throw notFound("Varg");
    await audit(req, "varg.delete", "varg", row.id, { school: existing.school_name });
    return success(res, { id: row.id, deleted: true });
  })
);

router.post(
  "/:id/restore",
  requireStaff,
  asyncHandler(async (req, res) => {
    const existing = await loadInScope(req, { trashed: true });
    const [row] = await query(
      `UPDATE vargs SET deleted_at = NULL, updated_at = NOW()
       WHERE id = $1 AND deleted_at IS NOT NULL RETURNING id`,
      [existing.id]
    );
    if (!row) throw notFound("Varg");
    return success(res, { id: row.id, restored: true });
  })
);

// Post-publication moderation. A self-published listing is live from the
// moment it is submitted; this is how an administrator takes it down
// (UNPUBLISHED), marks it for correction (FLAGGED, with a reason), or puts it
// back (PUBLISHED).
const moderateSchema = z.object({
  action: z.enum(["publish", "unpublish", "flag"]),
  reason: z.string().trim().max(500, "Reason cannot exceed 500 characters").optional().default(""),
}).refine((v) => v.action !== "flag" || v.reason.length >= 5, {
  message: "Give a reason (at least 5 characters) when flagging a listing", path: ["reason"],
});

const MODERATION = {
  publish: { status: "PUBLISHED", active: true },
  unpublish: { status: "UNPUBLISHED", active: false },
  flag: { status: "FLAGGED", active: false },
};

router.post(
  "/:id/moderate",
  requireStaff,
  asyncHandler(async (req, res) => {
    const existing = await loadInScope(req);
    const parsed = moderateSchema.safeParse(req.body ?? {});
    if (!parsed.success)
      throw validation(parsed.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })));
    const { action, reason } = parsed.data;
    const next = MODERATION[action];
    const [row] = await query(
      `UPDATE vargs SET status = $1, is_active = $2,
              flag_reason = CASE WHEN $1 = 'FLAGGED' THEN $3 ELSE '' END,
              moderated_by = $4, moderated_at = NOW(), updated_at = NOW()
       WHERE id = $5 RETURNING *`,
      [next.status, next.active, reason, req.user.id, existing.id]
    );
    await audit(req, `varg.${action}`, "varg", row.id, { from: existing.status, to: row.status, reason, school: row.school_name });
    return success(res, row);
  })
);

export default router;
