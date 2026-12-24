// Cross-script name matching, Marathi (Devanagari) ↔ English (Latin).
//
// A Leader typed "अथर्व जोशी" on one sheet and searched as "atharva joshi" —
// or saved as "Rajesh Patil" and searched as "राजेश" — must still match. Names
// are reduced to a loose phonetic key that both spellings share:
//
//   1. Devanagari is transliterated to Latin, consonant by consonant, with its
//      inherent "a" (राजेश → "raajesha", अथर्व → "atharva").
//   2. The key keeps what survives every common romanisation of a Marathi
//      name and drops what does not: case, spaces and punctuation; every "a"
//      (आ/अ and the inherent vowel are written a, aa or not at all) and every
//      "h" (aspirates थ/त, श/स, ch/c are written with or without it); doubled
//      letters (ee/i, oo/u, ll/l); and a few letters people use for one sound
//      (w/v, z/j, f/ph, q/k, x/ksh as in Laxman / लक्ष्मण, m/n before a
//      consonant).
//
//   "Rajesh Patil" → rjesptil    राजेश पाटील → rjesptil
//   "atharva joshi" → trvjosi    अथर्व जोशी  → trvjosi
//
// It is a search aid, not a spelling: a key is only ever compared with other
// keys. Pure and dependency-free.

const VOWELS = {
  "अ": "a", "आ": "aa", "इ": "i", "ई": "ii", "उ": "u", "ऊ": "uu", "ऋ": "ru", "ॠ": "ru",
  "ए": "e", "ऐ": "ai", "ओ": "o", "औ": "au", "ऍ": "e", "ऑ": "o", "ऌ": "lu",
};

const SIGNS = {
  "ा": "aa", "ि": "i", "ी": "ii", "ु": "u", "ू": "uu", "ृ": "ru", "ॄ": "ru",
  "े": "e", "ै": "ai", "ो": "o", "ौ": "au", "ॅ": "e", "ॉ": "o", "ॢ": "lu",
};

const CONSONANTS = {
  "क": "k", "ख": "kh", "ग": "g", "घ": "gh", "ङ": "n",
  "च": "ch", "छ": "chh", "ज": "j", "झ": "jh", "ञ": "n",
  "ट": "t", "ठ": "th", "ड": "d", "ढ": "dh", "ण": "n",
  "त": "t", "थ": "th", "द": "d", "ध": "dh", "न": "n",
  "प": "p", "फ": "ph", "ब": "b", "भ": "bh", "म": "m",
  "य": "y", "र": "r", "ल": "l", "व": "v", "ळ": "l",
  "श": "sh", "ष": "sh", "स": "s", "ह": "h",
  // Nukta forms, precomposed.
  "क़": "k", "ख़": "kh", "ग़": "g", "ज़": "z", "ड़": "d", "ढ़": "dh", "फ़": "f", "य़": "y", "ऱ": "r", "ऴ": "l",
};

const VIRAMA = "्";
const NUKTA = "़";
const MARKS = { "ं": "n", "ँ": "n", "ः": "h", "ऽ": "" };
const DIGITS = "०१२३४५६७८९";

/**
 * Devanagari → Latin, lower case. Other characters pass through unchanged, so
 * a name already in Latin script comes back as it was (lower-cased).
 */
export function toLatin(input) {
  const s = String(input ?? "").normalize("NFC");
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    // ज्ञ is "dny" in Marathi (प्रज्ञा → Pradnya; also written gy / gn).
    if (ch === "ज" && s[i + 1] === VIRAMA && s[i + 2] === "ञ") {
      out += "dny";
      i += 2;
      if (SIGNS[s[i + 1]] !== undefined) { out += SIGNS[s[i + 1]]; i++; }
      else if (s[i + 1] !== VIRAMA) out += "a";
      continue;
    }
    if (CONSONANTS[ch] !== undefined) {
      out += CONSONANTS[ch];
      let next = s[i + 1];
      if (next === NUKTA) { i++; next = s[i + 1]; }
      if (next === VIRAMA) i++;
      else if (SIGNS[next] !== undefined) { out += SIGNS[next]; i++; }
      else out += "a";
      continue;
    }
    if (VOWELS[ch] !== undefined) { out += VOWELS[ch]; continue; }
    if (MARKS[ch] !== undefined) { out += MARKS[ch]; continue; }
    if (SIGNS[ch] !== undefined) { out += SIGNS[ch]; continue; }
    const digit = DIGITS.indexOf(ch);
    if (digit !== -1) { out += String(digit); continue; }
    if (ch === VIRAMA || ch === NUKTA) continue;
    out += ch;
  }
  return out.toLowerCase();
}

/** The loose phonetic key of a name, in either script (see above). */
export function phoneticKey(input) {
  return toLatin(input)
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "") // é → e
    .replace(/[^a-z0-9]/g, "")
    .replace(/ee/g, "i")
    .replace(/oo/g, "u")
    .replace(/w/g, "v")
    .replace(/z/g, "j")
    .replace(/q/g, "k")
    .replace(/x/g, "ks")
    .replace(/ph/g, "f").replace(/f/g, "p")
    .replace(/[ah]/g, "")
    .replace(/m(?=[bcdfgjklnpqrstvxyz])/g, "n")
    .replace(/(.)\1+/g, "$1");
}

// The same text as a plain (same-script) search sees it: case, spacing.
const plain = (s) => String(s ?? "").normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Whether `name` matches the search `q`: a case-insensitive part of it in the
 * same script, or — across scripts — the key of `q` is a part of the key of
 * the name, or of one of its words. A key shorter than two letters (say "a")
 * is too loose to search by and only the plain match counts.
 */
export function nameMatches(name, q) {
  const needle = plain(q);
  if (!needle) return true;
  if (plain(name).includes(needle)) return true;
  const qKey = phoneticKey(q);
  if (qKey.length < 2) return false;
  return phoneticKey(name).includes(qKey);
}
