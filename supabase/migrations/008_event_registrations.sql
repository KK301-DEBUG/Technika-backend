-- Event registrations (Technika '27): free for BIT Patna students and holders
-- of a paid alumni or delegate pass. One row per user per event; the event is
-- its slug from the frontend's src/lib/events-data.ts. Written only by the
-- backend (service role); users may read their own rows.
CREATE TABLE IF NOT EXISTS public.event_registrations (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  event_slug    TEXT NOT NULL CHECK (event_slug ~ '^[a-z0-9-]{1,64}$'),
  status        TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'cancelled')),
  registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, event_slug)
);

CREATE INDEX IF NOT EXISTS idx_event_reg_slug ON public.event_registrations(event_slug);

ALTER TABLE public.event_registrations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "event_registrations_select_own" ON public.event_registrations;
CREATE POLICY "event_registrations_select_own"
  ON public.event_registrations FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

REVOKE INSERT, UPDATE, DELETE ON public.event_registrations FROM anon, authenticated;
