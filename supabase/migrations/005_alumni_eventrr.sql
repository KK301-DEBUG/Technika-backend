-- Alumni payments move to Eventrr: link each registration to its Eventrr booking.
-- The old Cashfree columns stay (nullable) for historic rows.
ALTER TABLE alumni_registrations
  ADD COLUMN IF NOT EXISTS eventrr_booking_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_alumni_eventrr_booking
  ON alumni_registrations(eventrr_booking_id);
