import { query } from "../../db/pool.js";

// The AMRUT target-group castes (लक्ष्यित गट), Marathi and English, in the
// order AMRUT's own notices list them. Admins maintain the list afterwards
// from Admin → Master Management → Caste Master.
export const CASTES = [
  ["ब्राह्मण", "Brahmin"],
  ["सिंधी", "Sindhi"],
  ["मारवाडी", "Marwadi"],
  ["गुजराती", "Gujarati"],
  ["पटेल", "Patel"],
  ["राजपूत", "Rajput"],
  ["राजपुरोहित", "Rajpurohit"],
  ["हिंदू नेपाळी", "Hindu Nepali"],
  ["बनिया", "Baniya"],
  ["कम्मा", "Kamma"],
  ["कायस्थ", "Kayastha"],
  ["अय्यंगार", "Iyengar"],
  ["नायर", "Nair"],
  ["नायडू", "Naidu"],
  ["पाटीदार", "Patidar"],
  ["बंगाली", "Bengali"],
  ["भूमिहार", "Bhumihar"],
  ["येलमार", "Yelmar"],
  ["ठाकूर", "Thakur"],
  ["त्यागी", "Tyagi"],
  ["सेनगुंथर", "Sengunthar"],
  ["जाट", "Jat"],
  ["कानबी", "Kanbi"],
  ["कोमटी / वैश्य", "Komati / Vaishya"],
  ["लोहाणा", "Lohana"],
  ["खत्री", "Khatri"],
];

// Inserts every caste that is not already present (matched on either name,
// case-insensitively), so running it again never creates a duplicate.
export async function seedCastes() {
  let added = 0;
  for (const [i, [mr, en]] of CASTES.entries()) {
    const rows = await query(
      `INSERT INTO caste_masters (caste_name_mr, caste_name_en, display_order)
       SELECT $1::text, $2::text, $3::int
       WHERE NOT EXISTS (
         SELECT 1 FROM caste_masters
         WHERE LOWER(TRIM(caste_name_mr)) = LOWER(TRIM($1::text))
            OR LOWER(TRIM(caste_name_en)) = LOWER(TRIM($2::text))
       )
       RETURNING id`,
      [mr, en, i + 1]
    );
    added += rows.length;
  }
  return added;
}

// Boot-time: seeds only an empty table, so a caste an admin deleted is not
// brought back on the next restart.
export async function ensureCastes() {
  const [{ count }] = await query(`SELECT COUNT(*) AS count FROM caste_masters`);
  if (parseInt(count) > 0) return { seeded: false };
  const added = await seedCastes();
  console.log(`[castes] seeded ${added} castes`);
  return { seeded: true, added };
}
