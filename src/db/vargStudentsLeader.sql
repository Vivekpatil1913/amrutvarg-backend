-- ====================================================
-- AMRUT VARG STUDENTS: SR. NO., AGE, OPTIONAL DATE OF BIRTH, LEADER LOOKUP
--
-- The bulk-import sheet is now
--
--   Sr. No.* | Class* | Full Name* | Leader* | Mobile No. | Date of Birth | Category | Age
--
-- (* required). Leader is the existing pramukh_name column.
--
--   sr_no          the row's Sr. No. as uploaded (NULL on rows saved before it
--                  was stored; those are shown by position instead)
--   age            optional, a whole number of years
--   date_of_birth  now optional, so NOT NULL is dropped. A student without a
--                  date of birth is the same person as another row with the
--                  same name and class in the same varg (second unique index).
--
-- Non-destructive and safe to re-run: columns are only added, a constraint is
-- only relaxed, and every existing row keeps its values. Applied by
-- migrations/migrate.js and on every server start (src/db/ensureSchema.js).
-- ====================================================

-- Run only where varg_students exists: on every server start this file runs
-- before anyone may have applied schema.sql, and must never stop the server.
DO $$
BEGIN
  IF to_regclass('public.varg_students') IS NULL THEN
    RETURN;
  END IF;

  ALTER TABLE varg_students ADD COLUMN IF NOT EXISTS sr_no INTEGER;
  ALTER TABLE varg_students ADD COLUMN IF NOT EXISTS age   SMALLINT;
  ALTER TABLE varg_students ALTER COLUMN date_of_birth DROP NOT NULL;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_varg_students_age') THEN
    ALTER TABLE varg_students ADD CONSTRAINT chk_varg_students_age CHECK (age IS NULL OR age BETWEEN 1 AND 120);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_varg_students_sr_no') THEN
    ALTER TABLE varg_students ADD CONSTRAINT chk_varg_students_sr_no CHECK (sr_no IS NULL OR sr_no > 0);
  END IF;

  CREATE UNIQUE INDEX IF NOT EXISTS uq_varg_students_identity_nodob
    ON varg_students (varg_id, LOWER(full_name), LOWER(class_name))
    WHERE deleted_at IS NULL AND date_of_birth IS NULL;

  -- Leader-wise listing and search group students by the leader's name, case
  -- and spacing aside. leaders.routes.js LEADER_KEY must match this expression.
  CREATE INDEX IF NOT EXISTS idx_varg_students_leader
    ON varg_students (regexp_replace(LOWER(TRIM(pramukh_name)), '\s+', ' ', 'g'))
    WHERE deleted_at IS NULL;
END $$;
