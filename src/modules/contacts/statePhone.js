import { query, queryOne } from "../../db/pool.js";
import { normalisePhone, isTenDigits } from "./contacts.schema.js";

// The State / Main contact number: the one the website prints in its footer,
// copies from the Contact section and shows at the top of the call list.
//
// It is stored once, as this website_settings row. Everything that shows or
// edits it (Content > Contact Numbers, the Directory page, the settings map)
// goes through here, so there is no second copy to fall out of step.
export const STATE_PHONE_KEY = "state_coordinator_phone";

// "" when no number is set. A stored value that is not a usable number (the
// settings screen once accepted any text) counts as not set: the site must
// never render it as a dead tel: link.
export async function getStatePhone() {
  const row = await queryOne(
    `SELECT value, updated_at FROM website_settings WHERE setting_key = $1`,
    [STATE_PHONE_KEY]
  );
  const phone = normalisePhone(row?.value);
  return isTenDigits(phone)
    ? { phone, updated_at: row.updated_at }
    : { phone: "", updated_at: row?.updated_at ?? null };
}

// Adds the number or replaces the current one.
export async function setStatePhone(phone) {
  const [row] = await query(
    `INSERT INTO website_settings (setting_key, value, label, group_name)
     VALUES ($1, $2, 'State Coordinator Phone', 'contact')
     ON CONFLICT (setting_key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
     RETURNING value, updated_at`,
    [STATE_PHONE_KEY, phone]
  );
  return { phone: row.value, updated_at: row.updated_at };
}

// Blanks the row instead of removing it. A missing row is what the seed fills
// in, so removing it would let a later `npm run db:seed` bring the number back.
export async function clearStatePhone() {
  await query(
    `UPDATE website_settings SET value = '', updated_at = NOW() WHERE setting_key = $1`,
    [STATE_PHONE_KEY]
  );
}
