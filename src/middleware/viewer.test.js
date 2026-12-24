// The viewer role is read-only: the guard in middleware/auth.js, and that it
// is a state-level role everywhere else.
// Run with: npm test

import test from "node:test";
import assert from "node:assert/strict";
import { viewerReadOnly, requireStaff, VIEWER_FORBIDDEN, VIEWER_HIDDEN_MESSAGE } from "./auth.js";
import { pool } from "../db/pool.js";
import { ROLES, isStateRole, isStaffRole, scopeOf, ACTING_STATE_ROLES, STAFF_ROLES } from "../lib/scope.js";

test.after(() => pool.end());

const run = (role, method, path) => {
  const req = { method, path, user: role ? { id: 1, role } : undefined };
  let err = "none";
  viewerReadOnly(req, {}, (e) => { err = e; });
  return { req, err };
};

test("a viewer may read anything", () => {
  for (const path of ["/admin/vargs", "/admin/dashboard", "/admin/varg-activities/export.csv", "/admin/vargs/4/students/export", "/admin/users-x"]) {
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      const { req, err } = run(ROLES.VIEWER, method, path);
      assert.equal(err, undefined, `${method} ${path}`);
      assert.equal(req.user.role, ROLES.VIEWER);
    }
  }
});

test("a viewer's writes under /admin are refused with 403", () => {
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    for (const path of ["/admin/vargs", "/admin/vargs/4", "/admin/grievances/3", "/admin/submissions/register-participant", "/admin/notifications/read-all"]) {
      const { err } = run(ROLES.VIEWER, method, path);
      assert.equal(err?.status, 403, `${method} ${path}`);
      assert.equal(err.message, VIEWER_FORBIDDEN);
    }
  }
});

test("a viewer may list and open registered students but not update or delete them", () => {
  for (const path of ["/admin/registered-students", "/admin/registered-students/registration/5", "/admin/registered-students/varg_sheet/5"]) {
    assert.equal(run(ROLES.VIEWER, "GET", path).err, undefined, path);
  }
  for (const method of ["PUT", "PATCH", "DELETE", "POST"]) {
    for (const path of ["/admin/registered-students/registration/5", "/admin/registered-students/varg_sheet/5"]) {
      assert.equal(run(ROLES.VIEWER, method, path).err?.status, 403, `${method} ${path}`);
    }
  }
});

test("the Governance APIs (users, audit log, settings) are closed to a viewer, reads included", () => {
  for (const path of ["/admin/users", "/admin/users/3", "/admin/audit-logs", "/admin/audit-logs/export", "/admin/settings", "/admin/settings/bulk"]) {
    for (const method of ["GET", "POST", "PUT", "DELETE"]) {
      const { err } = run(ROLES.VIEWER, method, path);
      assert.equal(err?.status, 403, `${method} ${path}`);
      assert.equal(err.message, VIEWER_HIDDEN_MESSAGE);
    }
  }
  for (const role of [ROLES.SUPERADMIN, ROLES.ADMIN]) {
    assert.equal(run(role, "GET", "/admin/users").err, undefined, role);
  }
});

test("a viewer may sign in and out and look after their own account", () => {
  for (const path of ["/auth/login", "/auth/logout", "/auth/change-password", "/auth/profile"]) {
    const { req, err } = run(ROLES.VIEWER, path === "/auth/profile" ? "PATCH" : "POST", path);
    assert.equal(err, undefined, path);
    assert.ok(req.user);
  }
});

test("a viewer may download the import error report, the one export sent by POST", () => {
  const { req, err } = run(ROLES.VIEWER, "POST", "/admin/import-report.xlsx");
  assert.equal(err, undefined);
  assert.ok(req.user);
  assert.equal(run(ROLES.VIEWER, "POST", "/admin/import-report.xlsx/x").err?.status, 403);
});

test("outside /admin a viewer's write is made as a visitor, and staff guards answer 403", async () => {
  const { req, err } = run(ROLES.VIEWER, "POST", "/forms/register-participant");
  assert.equal(err, undefined);
  assert.equal(req.user, undefined);
  let staffErr;
  await requireStaff(req, {}, (e) => { staffErr = e; });
  assert.equal(staffErr?.status, 403);
});

test("other roles are untouched by the guard", () => {
  for (const role of [ROLES.SUPERADMIN, ROLES.ADMIN, ROLES.STATE, ROLES.DIVISION, ROLES.DISTRICT, undefined]) {
    const { req, err } = run(role, "POST", "/admin/vargs");
    assert.equal(err, undefined, String(role));
    assert.equal(req.user?.role, role);
  }
});

test("the viewer is a state-level staff role, but not an acting one", () => {
  assert.ok(isStateRole(ROLES.VIEWER) && isStaffRole(ROLES.VIEWER) && STAFF_ROLES.includes(ROLES.VIEWER));
  assert.equal(scopeOf({ role: ROLES.VIEWER }).level, "state");
  assert.ok(!ACTING_STATE_ROLES.includes(ROLES.VIEWER));
  assert.ok(ACTING_STATE_ROLES.includes(ROLES.ADMIN) && ACTING_STATE_ROLES.includes(ROLES.SUPERADMIN));
});
