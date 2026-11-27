-- Alumni Registrations Table (matches frontend schema + payment fields)
CREATE TABLE IF NOT EXISTS alumni_registrations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT NOT NULL,
  year_of_passing TEXT NOT NULL,
  merchandise_size TEXT,
  
  -- Payment fields (Cashfree)
  payment_status TEXT NOT NULL DEFAULT 'pending_payment',
  cashfree_order_id TEXT,
  payment_session_id TEXT,
  
  -- Timestamps
  registered_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  
  CONSTRAINT valid_payment_status CHECK (payment_status IN ('pending_payment', 'confirmed', 'failed'))
);

-- Indexes for faster lookups
CREATE INDEX IF NOT EXISTS idx_alumni_user_id ON alumni_registrations(user_id);
CREATE INDEX IF NOT EXISTS idx_alumni_order_id ON alumni_registrations(cashfree_order_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_alumni_user_unique ON alumni_registrations(user_id);

-- Enable Row Level Security
ALTER TABLE alumni_registrations ENABLE ROW LEVEL SECURITY;

-- Policy: Users can read their own registrations
CREATE POLICY "Users can view own registration"
  ON alumni_registrations
  FOR SELECT
  USING (auth.uid() = user_id);

-- Policy: Service role can do everything (for backend)
CREATE POLICY "Service role full access"
  ON alumni_registrations
  FOR ALL
  USING (auth.role() = 'service_role');
