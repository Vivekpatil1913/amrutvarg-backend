-- ====================================================
-- STATE CONTACT NUMBER: ONE COPY
--
-- The number used to be stored twice: in website_settings
-- (state_coordinator_phone) and inside the Directory page's JSON
-- (links.state_phone). It now lives only in website_settings.
--
-- This moves the Directory page's copy across and then drops it from the JSON.
-- With the key gone there is nothing left to move, so it takes effect once and
-- never touches a number edited in the CMS afterwards. Safe to re-run: applied
-- by migrations/migrate.js and on every server start (src/db/ensureSchema.js).
--
-- Which copy wins: the Directory page's, because it is the one visitors saw,
-- unless it is still the number the site shipped with. In that case whatever
-- website_settings holds is at least as recent a decision, so it is kept.
-- ====================================================

DO $$
DECLARE
  shipped CONSTANT TEXT := '9112227668';
  dir_phone TEXT;
BEGIN
  IF to_regclass('public.directory_section') IS NULL
     OR to_regclass('public.website_settings') IS NULL THEN
    RETURN;
  END IF;

  SELECT COALESCE(published->'links'->>'state_phone', '') INTO dir_phone
    FROM directory_section
   WHERE id = 1
     AND (published->'links' ? 'state_phone' OR draft->'links' ? 'state_phone')
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF dir_phone ~ '^[0-9]{10}$' THEN
    INSERT INTO website_settings (setting_key, value, label, group_name)
    VALUES ('state_coordinator_phone', dir_phone, 'State Coordinator Phone', 'contact')
    ON CONFLICT (setting_key) DO UPDATE
      SET value = EXCLUDED.value, updated_at = NOW()
      WHERE website_settings.value <> EXCLUDED.value
        AND (EXCLUDED.value <> shipped OR website_settings.value = '');
  END IF;

  UPDATE directory_section
     SET draft     = draft     #- '{links,state_phone}',
         published = published #- '{links,state_phone}'
   WHERE id = 1;
END $$;
