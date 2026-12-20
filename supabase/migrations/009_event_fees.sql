-- Paid event registration (Technika '27, as in 2K25): BIT Patna students are
-- free, paid alumni/delegate passes are free for solo events, everyone else
-- pays the event's fee through Eventrr. Adds payment columns to 008's table.
ALTER TABLE public.event_registrations
  ADD COLUMN IF NOT EXISTS name               TEXT CHECK (name IS NULL OR char_length(name) BETWEEN 2 AND 120),
  ADD COLUMN IF NOT EXISTS phone              TEXT,
  -- 0 = free registration.
  ADD COLUMN IF NOT EXISTS amount_paise       INTEGER NOT NULL DEFAULT 0 CHECK (amount_paise >= 0),
  ADD COLUMN IF NOT EXISTS eventrr_booking_id TEXT UNIQUE,
  ADD COLUMN IF NOT EXISTS updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE public.event_registrations DROP CONSTRAINT IF EXISTS event_registrations_status_check;
ALTER TABLE public.event_registrations ADD CONSTRAINT event_registrations_status_check
  CHECK (status IN ('pending_payment', 'confirmed', 'failed', 'cancelled'));

-- Pending payments are re-checked in the background (lib/reconcile.ts).
CREATE INDEX IF NOT EXISTS idx_event_reg_pending
  ON public.event_registrations(updated_at) WHERE status = 'pending_payment';
