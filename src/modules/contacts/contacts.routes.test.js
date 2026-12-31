// Add / update / delete of the contact numbers the website shows, exercised
// over real HTTP through the real router and guards. The database is a small
// in-memory stand-in, so no Postgres is needed.
// Run with: npm test

import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import jwt from "jsonwebtoken";
import { createApp } from "../../app.js";
import { pool } from "../../db/pool.js";
import { env } from "../../config/env.js";
import { DEFAULT_DIRECTORY } from "../directory/directory.defaults.js";
import { STATE_PHONE_KEY } from "./statePhone.js";

test.after(() => pool.end());

const VIBHAGS = [{ id: 1, name_mr: "पुणे" }, { id: 2, name_mr: "कोकण" }];
const DISTRICTS = [
  { id: 11, vibhag_id: 1, name_mr: "पुणे" },
  { id: 12, vibhag_id: 1, name_mr: "सातारा" },
  { id: 21, vibhag_id: 2, name_mr: "रायगड" },
];
const COLUMNS = ["division_mr", "division_en", "role", "districts", "name", "email", "phone", "is_active", "display_order"];

// Answers exactly the statements these routes send. Anything else throws, so a
// changed query fails the test instead of quietly matching nothing.
function fakeDb({ role = "admin", settings = {} } = {}) {
  const db = { settings: new Map(Object.entries(settings)), contacts: [], audits: [], nextId: 1 };
  const setting = (key) => (db.settings.has(key) ? [{ setting_key: key, value: db.settings.get(key), updated_at: "2026-12-31T00:00:00Z" }] : []);
  const live = (id) => db.contacts.find((c) => c.id === Number(id) && !c.deleted_at);

  db.query = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, " ").trim();
    const rows = (() => {
      if (/FROM admin_sessions/.test(s)) return [{ id: 1, user_id: 1, role, is_active: true, expires_at: new Date(Date.now() + 60_000) }];
      if (/^UPDATE admin_sessions/.test(s)) return [];
      if (/^INSERT INTO audit_logs/.test(s)) { db.audits.push({ action: params[1], details: JSON.parse(params[4]) }); return []; }

      if (/^INSERT INTO website_settings/.test(s)) { db.settings.set(params[0], params[1]); return setting(params[0]); }
      if (/^UPDATE website_settings SET value = ''/.test(s)) { db.settings.set(params[0], ""); return []; }
      if (/^UPDATE website_settings SET value = \$1/.test(s)) {
        if (!db.settings.has(params[1])) return [];
        db.settings.set(params[1], params[0]);
        return setting(params[1]);
      }
      if (/FROM website_settings WHERE setting_key = \$1/.test(s)) return setting(params[0]);

      if (/^INSERT INTO directory_section/.test(s)) return [];
      if (/FROM directory_section/.test(s)) return [{ draft: DEFAULT_DIRECTORY, published: DEFAULT_DIRECTORY }];
      if (/FROM vibhags/.test(s)) return VIBHAGS.filter((v) => v.name_mr === params[0]);
      if (/FROM districts/.test(s)) return DISTRICTS.filter((d) => d.name_mr === params[0]);

      if (/^INSERT INTO district_contacts/.test(s)) {
        const row = { id: db.nextId++, ...Object.fromEntries(COLUMNS.map((c, i) => [c, params[i]])), deleted_at: null };
        db.contacts.push(row);
        return [row];
      }
      if (/^UPDATE district_contacts SET division_mr/.test(s)) {
        return [Object.assign(live(params[9]), Object.fromEntries(COLUMNS.map((c, i) => [c, params[i]])))];
      }
      if (/^UPDATE district_contacts SET deleted_at = NOW/.test(s)) {
        const row = live(params[0]);
        if (row) row.deleted_at = new Date();
        return row ? [{ id: row.id }] : [];
      }
      if (/FROM district_contacts WHERE id = \$1/.test(s)) return [live(params[0])].filter(Boolean);
      if (/FROM district_contacts WHERE is_active = TRUE AND deleted_at IS NULL/.test(s)) {
        return db.contacts.filter((c) => c.is_active && !c.deleted_at);
      }
      throw new Error(`Unexpected SQL: ${s}`);
    })();
    return { rows };
  };
  return db;
}

async function serve(t, options) {
  const db = fakeDb(options);
  t.mock.method(pool, "query", db.query);
  const server = createApp().listen(0);
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const token = jwt.sign({ sid: 1 }, env.jwt.secret);
  const call = async (method, path, body, { anonymous = false } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...(!anonymous && { Authorization: `Bearer ${token}` }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, ...(await res.json()) };
  };
  // What a visitor's browser sees.
  const visit = (path) => call("GET", path, undefined, { anonymous: true });
  return { db, call, visit };
}

const MANAGER = {
  division_mr: "पुणे", division_en: "Pune", role: "districtManager", districts: ["सातारा"],
  name: "चाचणी व्यवस्थापक", email: "", phone: "+91 98765 43210", is_active: true, display_order: 0,
};

// ── State / Main contact number ─────────────────────────────────────────────

test("the state number is added, updated and deleted, and the site follows each change", async (t) => {
  const { db, call, visit } = await serve(t);
  assert.equal((await visit("/public/contacts/state")).data.phone, "", "nothing set yet");

  const added = await call("PUT", "/admin/contacts/state", { phone: "+91 90000 11111" });
  assert.equal(added.status, 200);
  assert.equal(added.data.phone, "9000011111");
  assert.equal((await visit("/public/contacts/state")).data.phone, "9000011111");

  assert.equal((await call("PUT", "/admin/contacts/state", { phone: "9000022222" })).status, 200);
  assert.equal((await visit("/public/contacts/state")).data.phone, "9000022222");
  // The Directory page's record carries the same number, not a copy of its own.
  assert.equal((await visit("/public/directory")).data.links.state_phone, "9000022222");

  assert.equal((await call("DELETE", "/admin/contacts/state")).status, 200);
  assert.equal((await visit("/public/contacts/state")).data.phone, "");
  assert.equal((await visit("/public/directory")).data.links.state_phone, "");
  assert.equal((await call("DELETE", "/admin/contacts/state")).status, 404, "already gone");

  // Blanked, not removed: a missing row is what the seed would fill in again.
  assert.equal(db.settings.get(STATE_PHONE_KEY), "");
  assert.deepEqual(db.audits.map((a) => a.action), ["contact.state.create", "contact.state.update", "contact.state.delete"]);
});

test("an invalid state number is refused and the current one stays", async (t) => {
  const { call, visit } = await serve(t, { settings: { [STATE_PHONE_KEY]: "9000011111" } });
  for (const body of [{}, { phone: "" }, { phone: "   " }, { phone: "12345" }, { phone: "98765432101" }, { phone: "98765abc43210" }, { phone: 9000011111 }, { phone: null }]) {
    const res = await call("PUT", "/admin/contacts/state", body);
    assert.equal(res.status, 422, JSON.stringify(body));
    assert.equal(res.error.details[0].field, "phone");
  }
  assert.equal((await visit("/public/contacts/state")).data.phone, "9000011111");
});

test("a stored value that is not a phone number is not sent to the site", async (t) => {
  const { visit } = await serve(t, { settings: { [STATE_PHONE_KEY]: "call the office" } });
  assert.equal((await visit("/public/contacts/state")).data.phone, "");
});

test("the settings screen's API applies the same rules to the state number only", async (t) => {
  const { db, call } = await serve(t, { settings: { [STATE_PHONE_KEY]: "9000011111", site_title_en: "Amrut Varg" } });
  assert.equal((await call("PUT", `/admin/settings/${STATE_PHONE_KEY}`, { value: "123" })).status, 422);
  assert.equal((await call("PUT", `/admin/settings/${STATE_PHONE_KEY}`, { value: "+91-90000-22222" })).status, 200);
  assert.equal(db.settings.get(STATE_PHONE_KEY), "9000022222");
  assert.equal((await call("PUT", "/admin/settings/site_title_en", { value: "123" })).status, 200);
});

// ── District manager contacts ───────────────────────────────────────────────

test("a district manager's number is added, updated and deleted, and the site follows", async (t) => {
  const { db, call, visit } = await serve(t);

  const added = await call("POST", "/admin/contacts", MANAGER);
  assert.equal(added.status, 201);
  let shown = (await visit("/public/contacts")).data;
  assert.deepEqual(shown.map((c) => [c.name, c.phone, c.districts]), [[MANAGER.name, "9876543210", ["सातारा"]]]);

  const path = `/admin/contacts/${added.data.id}`;
  assert.equal((await call("PUT", path, { ...MANAGER, phone: "9000033333" })).status, 200);
  shown = (await visit("/public/contacts")).data;
  assert.deepEqual(shown.map((c) => c.phone), ["9000033333"]);

  assert.equal((await call("DELETE", path)).status, 200);
  assert.deepEqual((await visit("/public/contacts")).data, []);
  assert.equal((await call("DELETE", path)).status, 404);
  assert.equal((await call("PUT", path, MANAGER)).status, 404);
  assert.deepEqual(db.audits.map((a) => a.action), ["contact.create", "contact.update", "contact.delete"]);
});

test("a hidden contact is not sent to the site", async (t) => {
  const { call, visit } = await serve(t);
  await call("POST", "/admin/contacts", { ...MANAGER, is_active: false });
  assert.deepEqual((await visit("/public/contacts")).data, []);
});

test("a bad number, role, or district outside the division is refused by field", async (t) => {
  const { db, call } = await serve(t);
  for (const [over, field] of [[{ phone: "123" }, "phone"], [{ role: "nobody" }, "role"], [{ districts: ["रायगड"] }, "districts"], [{ division_mr: "x" }, "division_mr"]]) {
    const res = await call("POST", "/admin/contacts", { ...MANAGER, ...over });
    assert.equal(res.status, 422, field);
    assert.ok(res.error.details.some((d) => d.field === field), field);
  }
  assert.equal(db.contacts.length, 0);
});

// ── Access and caching ──────────────────────────────────────────────────────

const WRITES = [
  ["PUT", "/admin/contacts/state", { phone: "9000011111" }],
  ["DELETE", "/admin/contacts/state"],
  ["POST", "/admin/contacts", MANAGER],
  ["PUT", "/admin/contacts/1", MANAGER],
  ["DELETE", "/admin/contacts/1"],
];

test("only acting state-level roles may change a number", async (t) => {
  for (const role of ["viewer", "division_manager", "district_manager"]) {
    await t.test(role, async (tt) => {
      const { db, call } = await serve(tt, { role, settings: { [STATE_PHONE_KEY]: "9000099999" } });
      for (const [method, path, body] of WRITES) assert.equal((await call(method, path, body)).status, 403, `${method} ${path}`);
      assert.equal(db.settings.get(STATE_PHONE_KEY), "9000099999");
    });
  }
  for (const role of ["superadmin", "admin", "state_coordinator"]) {
    await t.test(role, async (tt) => {
      const { call } = await serve(tt, { role });
      assert.equal((await call("PUT", "/admin/contacts/state", { phone: "9000011111" })).status, 200);
    });
  }
});

test("a visitor can read the numbers but not change them", async (t) => {
  const { call } = await serve(t);
  for (const [method, path, body] of WRITES) {
    assert.equal((await call(method, path, body, { anonymous: true })).status, 401, `${method} ${path}`);
  }
  for (const method of ["PUT", "DELETE"]) {
    assert.equal((await call(method, "/public/contacts/state", { phone: "9000011111" })).status, 404, method);
  }
});

test("no public response carrying a number may be cached", async (t) => {
  const { visit } = await serve(t);
  for (const path of ["/public/contacts", "/public/contacts/state", "/public/directory"]) {
    assert.equal((await visit(path)).headers.get("cache-control"), "no-store", path);
  }
});
