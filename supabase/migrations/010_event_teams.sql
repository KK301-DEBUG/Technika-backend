-- Team details for event registrations (as in 2K25): every member's name,
-- email, phone and college. The row's own user is the leader, not in `members`.
ALTER TABLE public.event_registrations
  ADD COLUMN IF NOT EXISTS email   TEXT,
  ADD COLUMN IF NOT EXISTS college TEXT,
  ADD COLUMN IF NOT EXISTS entry   TEXT CHECK (entry IN ('solo', 'team')),
  ADD COLUMN IF NOT EXISTS members JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(members) = 'array');
