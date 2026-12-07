-- ====================================================
-- ENTRY SOURCE: BULK IMPORTED vs MANUAL ENTRY
-- Every AMRUT Varg activity report, Varg listing and student registration
-- records whether it was created by an Excel bulk import (is_imported = TRUE)
-- or entered by hand through a public or admin form (FALSE, the default).
--
-- Added in place with a default, so every existing row reads as a manual
-- entry and every single-form insert that does not name the column stays
-- manual. Only the bulk-import routes write TRUE. Safe to re-run: this file is
-- applied by migrations/migrate.js (inside schema.sql) AND on every server
-- start (src/db/ensureSchema.js), so a GET can never meet a missing column.
-- ====================================================

ALTER TABLE varg_activities  ADD COLUMN IF NOT EXISTS is_imported BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE vargs            ADD COLUMN IF NOT EXISTS is_imported BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE form_submissions ADD COLUMN IF NOT EXISTS is_imported BOOLEAN NOT NULL DEFAULT FALSE;

-- Activity reports imported before this column existed are marked by their
-- older `source` column; their listings inherit the flag. Only FALSE rows are
-- touched, so re-running changes nothing.
UPDATE varg_activities SET is_imported = TRUE WHERE source = 'import' AND is_imported = FALSE;
UPDATE vargs v SET is_imported = TRUE
  FROM varg_activities a
 WHERE a.varg_id = v.id AND a.source = 'import' AND v.is_imported = FALSE;

CREATE INDEX IF NOT EXISTS idx_varg_activities_imported ON varg_activities(is_imported) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_vargs_imported ON vargs(is_imported) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_submissions_imported ON form_submissions(form_type, is_imported) WHERE deleted_at IS NULL;
-- Duplicate checks look students up by name, normalised as
-- students.duplicates.js SQL_NAME does it (the expressions must match).
CREATE INDEX IF NOT EXISTS idx_submissions_participant_name
  ON form_submissions (regexp_replace(LOWER(TRIM(data->>'name')), '\s+', ' ', 'g'))
  WHERE form_type = 'participant' AND deleted_at IS NULL;
