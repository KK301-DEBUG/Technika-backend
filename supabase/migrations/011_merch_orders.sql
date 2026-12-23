-- Merchandise orders (Technika '27), paid through Eventrr (event
-- EVENTRR_MERCH_EVENT_ID). A user can place many. Written only by the backend.
CREATE TABLE IF NOT EXISTS public.merch_orders (
  id                 UUID PRIMARY KEY,
  user_id            UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  full_name          TEXT NOT NULL CHECK (char_length(full_name) BETWEEN 1 AND 120),
  email              TEXT NOT NULL,
  phone              TEXT NOT NULL,
  college            TEXT NOT NULL CHECK (char_length(college) BETWEEN 1 AND 160),
  -- [{ "type": "jacket", "size": "M", "quantity": 2 }, ...]
  items              JSONB NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) > 0),
  quantity           INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 10),
  amount_paise       INTEGER NOT NULL CHECK (amount_paise > 0),
  payment_status     TEXT NOT NULL DEFAULT 'pending_payment'
                     CHECK (payment_status IN ('pending_payment', 'confirmed', 'failed')),
  eventrr_booking_id TEXT NOT NULL UNIQUE,
  registered_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_merch_orders_user ON public.merch_orders(user_id, registered_at DESC);

ALTER TABLE public.merch_orders ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "merch_orders_select_own" ON public.merch_orders;
CREATE POLICY "merch_orders_select_own"
  ON public.merch_orders
  FOR SELECT
  TO authenticated
  USING ((SELECT auth.uid()) = user_id);

REVOKE INSERT, UPDATE, DELETE ON public.merch_orders FROM anon, authenticated;
