-- Contact Submissions Table
CREATE TABLE IF NOT EXISTS contact_submissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  category TEXT NOT NULL,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  responded_at TIMESTAMPTZ,
  
  CONSTRAINT valid_category CHECK (category IN ('participation', 'college-delegation', 'partnership', 'visit', 'other')),
  CONSTRAINT valid_status CHECK (status IN ('new', 'read', 'responded', 'archived'))
);

-- Index for faster lookups
CREATE INDEX IF NOT EXISTS idx_contact_created_at ON contact_submissions(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_contact_status ON contact_submissions(status);

-- Enable Row Level Security
ALTER TABLE contact_submissions ENABLE ROW LEVEL SECURITY;

-- Policy: Anyone can insert (contact form is public)
CREATE POLICY "Anyone can submit contact form"
  ON contact_submissions
  FOR INSERT
  WITH CHECK (true);

-- Policy: Service role can do everything (for admin/backend)
CREATE POLICY "Service role full access"
  ON contact_submissions
  FOR ALL
  USING (auth.role() = 'service_role');
