-- The alumni welcome kit size was removed from the registration form.
-- Drops the column; existing values are discarded.
ALTER TABLE alumni_registrations
  DROP COLUMN IF EXISTS merchandise_size;
