import { z } from "zod";

// Field rules for a district contact.
//
// The admin form applies the same limits so mistakes surface early, but this is
// what decides: a crafted request cannot store a blank name, an address that is
// not an email, or a phone number the site would render as a dead tel: link.
//
// Relationships — that the division is a real vibhag, that each district
// belongs to it, that the role exists in the Directory section — need the
// database and are checked in the route.

// Digits only, with an optional country code or trunk 0 removed. The length
// test is what decides a "91" prefix is a country code: a ten-digit number can
// itself start with 91, and stripping that would quietly corrupt it.
export const normalisePhone = (value) => {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
  if (digits.length === 13 && digits.startsWith("091")) return digits.slice(3);
  if (digits.length === 14 && digits.startsWith("0091")) return digits.slice(4);
  if (digits.length === 11 && digits.startsWith("0")) return digits.slice(1);
  return digits;
};

export const isTenDigits = (value) => /^[0-9]{10}$/.test(value);

// What a phone number may be typed with. normalisePhone drops everything else,
// so without this "98765abc43210" would be stored as a number nobody typed.
const PHONE_CHARS = /^[0-9+\-\s().]*$/;
const PHONE_MESSAGE = "Enter a 10-digit mobile number";

const optionalText = (max) => z.string().trim().max(max, `Cannot exceed ${max} characters`);
const requiredText = (max, label) =>
  z.string().trim().min(1, `${label} is required`).max(max, `${label} cannot exceed ${max} characters`);

// A ten-digit number, or empty.
export const optionalPhone = optionalText(20)
  .refine((v) => PHONE_CHARS.test(v), PHONE_MESSAGE)
  .transform(normalisePhone)
  .refine((v) => v === "" || isTenDigits(v), PHONE_MESSAGE);

// The State / Main contact number. Required: removing it is its own action
// (DELETE), so a blank save is a mistake and not a way to take it off the site.
export const statePhoneSchema = z.object({
  phone: z
    .string({ required_error: "Phone number is required", invalid_type_error: PHONE_MESSAGE })
    .trim()
    .min(1, "Phone number is required")
    .pipe(optionalPhone.refine((v) => v !== "", PHONE_MESSAGE)),
});

export const contactSchema = z.object({
  division_mr: requiredText(100, "Division (Marathi)"),
  division_en: optionalText(100).default(""),
  role: requiredText(50, "Role").regex(/^[a-zA-Z0-9_-]+$/, "Invalid role"),
  // Blank entries and duplicates are dropped rather than rejected: they come
  // from how the list is typed, not from a decision worth stopping a save for.
  districts: z
    .array(optionalText(100))
    .max(40, "At most 40 districts")
    .default([])
    .transform((list) => [...new Set(list.filter(Boolean))]),
  name: requiredText(200, "Name"),
  email: optionalText(200)
    .refine((v) => v === "" || z.string().email().safeParse(v).success, "Enter a valid email address")
    .default(""),
  phone: optionalPhone.default(""),
  is_active: z.boolean().default(true),
  display_order: z.coerce
    .number({ invalid_type_error: "Display order must be a number" })
    .int("Display order must be a whole number")
    .min(0, "Display order cannot be negative")
    .max(9999, "Display order cannot exceed 9999")
    .default(0),
});

export function parseContact(body) {
  return contactSchema.safeParse(body);
}

export function issuesOf(error) {
  return error.issues.map((i) => ({ field: i.path.join("."), message: i.message }));
}
