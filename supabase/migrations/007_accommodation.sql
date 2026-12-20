-- Accommodation (Technika '27): one stay per user, paid through Eventrr
-- (event EVENTRR_ACCOMMODATION_EVENT_ID). Written only by the backend.
CREATE TABLE IF NOT EXISTS public.accommodation_registrations (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  full_name          TEXT NOT NULL CHECK (char_length(full_name) BETWEEN 2 AND 120),
  email              TEXT NOT NULL,
  phone              TEXT NOT NULL,
  college            TEXT NOT NULL CHECK (char_length(college) BETWEEN 2 AND 120),
  preferences        TEXT CHECK (preferences IS NULL OR char_length(preferences) <= 500),
  payment_status     TEXT NOT NULL DEFAULT 'pending_payment'
                     CHECK (payment_status IN ('pending_payment', 'confirmed', 'failed')),
  eventrr_booking_id TEXT,
  registered_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_accommodation_user ON public.accommodation_registrations(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_accommodation_booking ON public.accommodation_registrations(eventrr_booking_id);

ALTER TABLE public.accommodation_registrations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "accommodation_select_own" ON public.accommodation_registrations;
CREATE POLICY "accommodation_select_own"
  ON public.accommodation_registrations
  FOR SELECT
  TO authenticated
  USING ((SELECT auth.uid()) = user_id);

REVOKE INSERT, UPDATE, DELETE ON public.accommodation_registrations FROM anon, authenticated;
