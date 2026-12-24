import jwt from "jsonwebtoken";
import { query, queryOne } from "../db/pool.js";
import { env } from "../config/env.js";
import { unauthorized, forbidden, asyncHandler } from "../lib/errors.js";
import { isStateRole, isStaffRole, isViewerRole } from "../lib/scope.js";

export async function attachUser(req, res, next) {
  try {
    const token =
      req.cookies?.av_admin_session ||
      req.headers.authorization?.replace(/^Bearer\s+/, "");

    if (!token) return next();

    const payload = jwt.verify(token, env.jwt.secret);
    const session = await queryOne(
      `SELECT s.id, s.expires_at, u.id AS user_id, u.email, u.name, u.role, u.avatar_url, u.is_active,
              u.vibhag_id, u.district_id, u.phone
       FROM admin_sessions s
       JOIN admin_users u ON u.id = s.user_id
       WHERE s.id = $1 AND s.revoked_at IS NULL`,
      [payload.sid]
    );

    if (!session || new Date(session.expires_at) < new Date()) return next();
    if (!session.is_active) return next();

    // Slide expiry
    const newExpiry = new Date(Date.now() + env.jwt.sessionHours * 60 * 60 * 1000);
    await query(`UPDATE admin_sessions SET expires_at = $1 WHERE id = $2`, [
      newExpiry,
      session.id,
    ]);

    req.user = {
      id: session.user_id,
      email: session.email,
      name: session.name,
      role: session.role,
      avatarUrl: session.avatar_url,
      vibhagId: session.vibhag_id,
      districtId: session.district_id,
      phone: session.phone,
    };
  } catch {
    // Invalid token — just skip
  }
  next();
}

// ── Viewer: read-only ───────────────────────────────────────────────────────
// A viewer may read (GET / HEAD / OPTIONS) and download, sign in and out, and
// look after their own account (/auth/profile, /auth/change-password). The
// one export sent by POST, /admin/import-report.xlsx, only turns the rows it
// is given into a spreadsheet and writes nothing, so it is allowed too. Any
// other write is refused with 403, wherever it is mounted:
//   /admin/...   refused here outright;
//   elsewhere    (public forms, and the staff routes that submissionsRoutes
//                also exposes under /forms) the viewer is treated as a
//                visitor, so the public forms still work in the same browser,
//                and the staff guards below answer 403 rather than 401.
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const VIEWER_WRITE_ALLOWED = /^\/(auth(\/|$)|admin\/import-report\.xlsx\/?$)/;
export const VIEWER_FORBIDDEN = "Viewer accounts are view-only: this change is not allowed";
// A viewer sees the Overview and Operations screens only. The Governance
// screens (Users & Roles, Audit Log, Website Settings) are hidden from it, and
// their APIs, which hold staff names, emails, phone numbers and activity, are
// not read by any screen a viewer may open, so they are closed to it outright.
const VIEWER_HIDDEN = /^\/admin\/(users|audit-logs|settings)(\/|$)/;
export const VIEWER_HIDDEN_MESSAGE = "This section is not available to Viewer accounts";

export function viewerReadOnly(req, _res, next) {
  if (!req.user || !isViewerRole(req.user.role)) return next();
  if (VIEWER_HIDDEN.test(req.path)) return next(forbidden(VIEWER_HIDDEN_MESSAGE));
  if (READ_METHODS.has(req.method)) return next();
  if (VIEWER_WRITE_ALLOWED.test(req.path)) return next();
  if (/^\/admin(\/|$)/.test(req.path)) return next(forbidden(VIEWER_FORBIDDEN));
  req.user = undefined;
  req.viewerWriteBlocked = true;
  return next();
}

const missingUser = (req) => (req.viewerWriteBlocked ? forbidden(VIEWER_FORBIDDEN) : unauthorized());

export const requireAuth = asyncHandler(async (req, _res, next) => {
  if (!req.user) throw missingUser(req);
  next();
});

export const requireAdmin = asyncHandler(async (req, _res, next) => {
  if (!req.user) throw missingUser(req);
  // Signed in but not state level: a permission problem, not an expired
  // session, so 403 — a 401 sends the admin panel back to the login screen.
  if (!isStateRole(req.user.role)) {
    throw forbidden("State-level access required");
  }
  next();
});

// Any of the three administrative tiers. Routes behind this one must narrow
// what they read and write to the caller's jurisdiction (src/lib/scope.js);
// passing this check says only that the caller is staff, not where.
export const requireStaff = asyncHandler(async (req, _res, next) => {
  if (!req.user) throw missingUser(req);
  if (!isStaffRole(req.user.role)) throw forbidden("Staff access required");
  next();
});
