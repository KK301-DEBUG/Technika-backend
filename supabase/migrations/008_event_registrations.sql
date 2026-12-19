-- Event registrations (Technika '27). One row per user per event.
-- Written only by the backend (service role). Paid events go through Eventrr;
-- free events and BIT Patna students are confirmed without payment.
CREATE TABLE IF NOT EXISTS public.event_registrations (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  event_id           INTEGER NOT NULL CHECK (event_id > 0),
  name               TEXT NOT NULL CHECK (char_length(name) BETWEEN 2 AND 120),
  email              TEXT NOT NULL,
  phone              TEXT NOT NULL,
  college            TEXT NOT NULL CHECK (char_length(college) BETWEEN 2 AND 120),
  team_name          TEXT CHECK (team_name IS NULL OR char_length(team_name) <= 80),
  members            JSONB NOT NULL DEFAULT '[]'::jsonb,
  status             TEXT NOT NULL DEFAULT 'pending_payment'
                     CHECK (status IN ('pending_payment', 'confirmed', 'failed')),
  -- 0 = free (free event or BIT Patna student).
  amount_paise       INTEGER NOT NULL DEFAULT 0 CHECK (amount_paise >= 0),
  eventrr_booking_id TEXT,
  registered_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_event_reg_user_event ON public.event_registrations(user_id, event_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_event_reg_booking ON public.event_registrations(eventrr_booking_id);
CREATE INDEX IF NOT EXISTS idx_event_reg_event ON public.event_registrations(event_id);

ALTER TABLE public.event_registrations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "event_registrations_select_own" ON public.event_registrations;
CREATE POLICY "event_registrations_select_own"
  ON public.event_registrations
  FOR SELECT
  TO authenticated
  USING ((SELECT auth.uid()) = user_id);

REVOKE INSERT, UPDATE, DELETE ON public.event_registrations FROM anon, authenticated;
