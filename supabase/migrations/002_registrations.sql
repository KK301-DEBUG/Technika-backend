-- General Registrations Table (for delegate/event registrations)
CREATE TABLE IF NOT EXISTS registrations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT NOT NULL,
  college TEXT NOT NULL,
  year_of_study TEXT NOT NULL,
  tshirt_size TEXT,
  
  -- Status
  status TEXT NOT NULL DEFAULT 'registered',
  
  -- Timestamps
  registered_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  
  CONSTRAINT valid_status CHECK (status IN ('registered', 'confirmed', 'cancelled'))
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_registrations_user_id ON registrations(user_id);
CREATE INDEX IF NOT EXISTS idx_registrations_email ON registrations(email);
CREATE UNIQUE INDEX IF NOT EXISTS idx_registrations_user_unique ON registrations(user_id);

-- Enable Row Level Security
ALTER TABLE registrations ENABLE ROW LEVEL SECURITY;

-- Policy: Users can read their own registrations
CREATE POLICY "Users can view own registration"
  ON registrations
  FOR SELECT
  USING (auth.uid() = user_id);

-- Policy: Users can insert their own registration
CREATE POLICY "Users can insert own registration"
  ON registrations
  FOR INSERT
  WITH CHECK (auth.uid() = user_id);

-- Policy: Users can update their own registration
CREATE POLICY "Users can update own registration"
  ON registrations
  FOR UPDATE
  USING (auth.uid() = user_id);

-- Policy: Service role can do everything
CREATE POLICY "Service role full access"
  ON registrations
  FOR ALL
  USING (auth.role() = 'service_role');
