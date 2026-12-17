import { z } from "zod";
import { isSafeHttpUrl, MAX_URL_LENGTH } from "../../lib/mediaUrl.js";

// Field rules for an Amrut Varg — the record that describes one school.
//
// Extracted so the rules can be exercised without a database, the way the
// other modules do it. The relationship checks (district belongs to vibhag,
// taluka belongs to district) need the masters and live in the route; this
// file is only about the shape and limits of the fields themselves.
//
// The admin form applies the same limits so mistakes surface while typing, but
// this is what decides.

export const MAX = {
  geo: 100,
  village: 120,
  school: 300,
  location: 200,
  varg: 200,
  coordinator: 200,
  enrollment: 100000,
};

// Indian mobile: ten digits, starting 6-9 — the rule the public forms use.
export const MOBILE = /^[6-9]\d{9}$/;

// Trimmed before the length is measured, so "   " is an empty value rather
// than a three-character one — which is what a bare .min(1) used to call it,
// letting a whitespace-only school name through.
const requiredText = (max, label) =>
  z.string().trim()
    .min(1, `${label} is required`)
    .max(max, `${label} cannot exceed ${max} characters`);

const optionalText = (max, label) =>
  z.string().trim().max(max, `${label} cannot exceed ${max} characters`).optional().default("");

// A master row id. Null, "" and absent all mean "not chosen"; anything else
// has to be a real positive integer before it is allowed near a query.
const optionalId = z
  .union([z.number().int().positive(), z.literal(null), z.literal("")])
  .optional()
  .nullable()
  .transform((v) => (v === "" || v === undefined ? null : v));

export const vargSchema = z.object({
  vibhag_mr: requiredText(MAX.geo, "Division"),
  vibhag_en: optionalText(MAX.geo, "Division (English)"),
  district_mr: requiredText(MAX.geo, "District"),
  district_en: optionalText(MAX.geo, "District (English)"),

  // Optional because the taluka master covers only a fraction of Maharashtra;
  // requiring it would make most districts impossible to file a school under.
  taluka: optionalText(MAX.geo, "Taluka"),

  // Stable references alongside the names. Optional, so the public
  // registration forms and any older client that posts names alone keep
  // working unchanged. Where they ARE sent, the route treats them as
  // authoritative and derives the names from them.
  district_id: optionalId,
  taluka_id: optionalId,

  // Free text, and deliberately not restricted to a character range: these
  // names are Marathi, and an ASCII-only rule would reject most of them.
  // Trimming is what makes a whitespace-only entry read as empty rather than
  // being stored as blanks.
  village: optionalText(MAX.village, "Village name"),

  school_name: requiredText(MAX.school, "School name"),
  // Where the varg meets, when that is not simply the school (a hall, a
  // temple, a ground). Optional: most vargs meet at the school itself.
  location_name: optionalText(MAX.location, "Location name"),
  // Kept: a self-published listing is registered under its varg name, and the
  // public cards show it in place of the school name.
  varg_name: optionalText(MAX.varg, "Varg name"),
  coordinator_name: optionalText(MAX.coordinator, "Coordinator name"),
  coordinator_mobile: z.string().trim().optional().default("")
    .refine((v) => v === "" || MOBILE.test(v), "Enter a valid 10-digit mobile number starting with 6-9"),

  enrollment_count: z.number().int().min(0).max(MAX.enrollment).optional().default(0),
  is_active: z.boolean().optional().default(true),
  display_order: z.number().int().optional().default(0),

  // An optional introduction video or website for the school. Optional by
  // design — most records have none — but when given it has to be an address
  // a browser can actually open, so javascript: and friends never reach a href.
  resource_url: z
    .string()
    .trim()
    .max(MAX_URL_LENGTH, `Cannot exceed ${MAX_URL_LENGTH} characters`)
    .optional()
    .default("")
    .refine((v) => v === "" || isSafeHttpUrl(v), "Enter a complete http:// or https:// address"),
});

// Reads the body of a create or update.
//
// The admin form posts multipart/form-data so the photographs travel with the
// record in one request: the fields as one JSON document in `data`, and the
// photographs already on the record that are to stay, as a JSON list of their
// URLs, in `keep_photos`. A plain JSON body — the list page's Active toggle —
// is the fields themselves, and says nothing about photographs.
//
// Returns { fields, keep, issues }. `keep` is null when the request did not
// mention photographs, which the update route reads as "leave them as they are".
export function readVargBody(body) {
  const issues = [];
  if (!body || typeof body.data !== "string") {
    return { fields: body ?? {}, keep: null, issues };
  }

  let fields = {};
  try {
    const parsed = JSON.parse(body.data);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) fields = parsed;
    else issues.push({ field: "data", message: "Invalid form data" });
  } catch {
    issues.push({ field: "data", message: "Invalid form data" });
  }

  let keep = null;
  if (typeof body.keep_photos === "string") {
    try {
      const list = JSON.parse(body.keep_photos);
      if (Array.isArray(list) && list.every((u) => typeof u === "string")) keep = list;
      else issues.push({ field: "photos", message: "Invalid photo list" });
    } catch {
      issues.push({ field: "photos", message: "Invalid photo list" });
    }
  }
  return { fields, keep, issues };
}
