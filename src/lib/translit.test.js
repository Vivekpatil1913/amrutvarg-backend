// Marathi ↔ English name matching for the Leader search.
// Run with: npm test

import test from "node:test";
import assert from "node:assert/strict";
import { toLatin, phoneticKey, nameMatches } from "./translit.js";

test("Devanagari is transliterated with its inherent vowel; Latin passes through", () => {
  assert.equal(toLatin("राजेश"), "raajesha");
  assert.equal(toLatin("अथर्व"), "atharva");
  assert.equal(toLatin("प्रज्ञा"), "pradnyaa");
  assert.equal(toLatin("Rajesh Patil"), "rajesh patil");
  assert.equal(toLatin("२०२६"), "2026");
});

test("a Marathi name and its usual English spelling share one key", () => {
  const pairs = [
    ["राजेश पाटील", "Rajesh Patil"], ["अथर्व जोशी", "Atharva Joshi"], ["प्रज्ञा रोडे", "Pradnya Rode"],
    ["ऋतुजा कुलकर्णी", "Rutuja Kulkarni"], ["अनिकेत बुंदिले", "Aniket Bundile"], ["प्रांजली महाजन", "Pranjali Mahajan"],
    ["ओंकार लक्ष्मण गांधी", "Omkar Laxman Gandhi"], ["चंद्रकांत चव्हाण", "Chandrakant Chavan"],
    ["संदीप शर्मा", "Sandeep Sharma"], ["हरेश खैरनार", "Haresh Khairnar"], ["वेदांश गणेश दिक्षीत", "Vedansh Ganesh Dixit"],
    ["खेमजी राऊत", "Khemji Raut"], ["सुनीता पाटील", "Sunita Patil"], ["विशाल", "Vishal"], ["आदित्य", "Aditya"],
  ];
  for (const [mr, en] of pairs) assert.equal(phoneticKey(mr), phoneticKey(en), `${mr} / ${en}`);
});

test("search matches across scripts, in part and in any case", () => {
  for (const [name, q] of [
    ["अथर्व जोशी", "atharva"], ["अथर्व जोशी", "joshi"], ["अथर्व जोशी", "Atharva Joshi"], ["अथर्व जोशी", "JOSHI"],
    ["राजेश पाटील", "rajesh"], ["राजेश पाटील", "patil"], ["Pradnya Rode", "प्रज्ञा"], ["Rutuja Kulkarni", "कुलकर्णी"],
    ["Rajesh Patil", "राजेश पाटील"],
  ]) assert.ok(nameMatches(name, q), `${name} <- ${q}`);
});

test("same-script search still works as a plain part match", () => {
  assert.ok(nameMatches("अथर्व जोशी", "जोशी"));
  assert.ok(nameMatches("अथर्व जोशी", "अथर्व  जो"));
  assert.ok(nameMatches("Pranjali Mahajan", "pran"));
  assert.ok(nameMatches("Pranjali Mahajan", "MAHAJAN"));
  assert.ok(nameMatches("Leader 100% (A_B)", "100%"));
});

test("different names do not match, and a one-letter key is too loose", () => {
  assert.ok(!nameMatches("अथर्व जोशी", "rajesh"));
  assert.ok(!nameMatches("Pradnya Rode", "patil"));
  assert.ok(!nameMatches("राजेश पाटील", "a"));
  assert.ok(!nameMatches("राजेश पाटील", "h"));
  assert.ok(nameMatches("anything", ""), "an empty search matches everything");
});
