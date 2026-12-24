// The Leaders routes: how a leader's name is keyed, and that they are mounted
// where /admin/vargs/leaders/... cannot be taken for a varg id.
// Run with: npm test

import test from "node:test";
import assert from "node:assert/strict";
import { buildRouter } from "../../routes/index.js";
import { pool } from "../../db/pool.js";
import leadersRoutes, { leaderKey } from "./leaders.routes.js";
import studentsRoutes from "./students.routes.js";
import vargsRoutes from "./vargs.routes.js";

test.after(() => pool.end());

test("a leader is one name, case and spacing aside", () => {
  assert.equal(leaderKey("  Leader   ALPHA "), "leader alpha");
  assert.equal(leaderKey("सुनीता  पाटील"), "सुनीता पाटील");
  assert.equal(leaderKey(undefined), "");
});

test("the leaders routes are mounted before /:id/students and /:id", () => {
  const stack = buildRouter().stack;
  const at = (handle) => stack.findIndex((layer) => layer.handle === handle);
  assert.ok(at(leadersRoutes) >= 0, "leaders routes are mounted");
  assert.ok(at(leadersRoutes) < at(studentsRoutes), "before the students routes (/:id/students)");
  assert.ok(at(studentsRoutes) < at(vargsRoutes), "students before the vargs routes (/:id)");
});
