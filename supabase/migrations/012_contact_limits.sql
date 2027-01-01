-- Contact form: enforce limits in the database.
--
-- The browser inserts straight into contact_submissions with the public key, so
-- the form's own checks can be skipped. For those inserts this:
--   * checks field formats and lengths, and sets status and created_at itself;
--   * limits messages per network address and overall;
--   * stops a message from being read as a spreadsheet formula (new rows are
--     copied to a Google Sheet).
-- Existing rows are not changed. Idempotent: safe to run more than once.

-- Recent submissions per address, kept for about an hour. No browser access.
CREATE TABLE IF NOT EXISTS public.contact_rate_limits (
  ip         TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_contact_rate_created ON public.contact_rate_limits (created_at);
ALTER TABLE public.contact_rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.contact_rate_limits FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.contact_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  -- Generous per address: a whole campus can share one.
  per_ip CONSTANT INT := 10;
  overall CONSTANT INT := 100;
  headers JSONB;
  client_ip TEXT;
BEGIN
  -- The dashboard and the service role are not limited.
  IF COALESCE(auth.role(), '') NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;

  NEW.name := btrim(NEW.name);
  NEW.email := lower(btrim(NEW.email));
  NEW.message := btrim(NEW.message, E' \t\r\n');
  IF NEW.name IS NULL OR char_length(NEW.name) NOT BETWEEN 2 AND 120 OR NEW.name ~ '^[=+@-]'
     OR NEW.email IS NULL OR char_length(NEW.email) > 254
     OR NEW.email !~ '^[a-z0-9_][^[:space:]@]*@[^[:space:]@]+\.[a-z]{2,}$'
     OR NEW.category IS NULL
     OR NEW.category NOT IN ('participation', 'college-delegation', 'partnership', 'visit', 'other')
     OR NEW.message IS NULL OR char_length(NEW.message) NOT BETWEEN 10 AND 4000 THEN
    RAISE EXCEPTION 'Invalid contact message' USING ERRCODE = '22023';
  END IF;

  -- A leading quote makes the sheet show the text instead of running it.
  IF NEW.message ~ '^[=+@-]' THEN
    NEW.message := '''' || NEW.message;
  END IF;
  NEW.status := 'new';
  NEW.created_at := NOW();

  -- cf-connecting-ip is set by Supabase's edge and can't be chosen by the sender.
  headers := COALESCE(NULLIF(current_setting('request.headers', TRUE), ''), '{}')::JSONB;
  client_ip := COALESCE(
    NULLIF(headers ->> 'cf-connecting-ip', ''),
    NULLIF(btrim(split_part(headers ->> 'x-forwarded-for', ',', 1)), ''),
    'unknown'
  );

  -- One at a time, so simultaneous requests can't all pass the count.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('technika:contact_guard'));
  DELETE FROM public.contact_rate_limits WHERE created_at < NOW() - INTERVAL '1 hour';
  IF (SELECT COUNT(*) FROM public.contact_rate_limits WHERE ip = client_ip) >= per_ip
     OR (SELECT COUNT(*) FROM public.contact_rate_limits) >= overall THEN
    RAISE EXCEPTION 'Too many messages. Please try again later.' USING ERRCODE = 'PT429';
  END IF;
  INSERT INTO public.contact_rate_limits (ip) VALUES (client_ip);

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.contact_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS contact_guard ON public.contact_submissions;
CREATE TRIGGER contact_guard
  BEFORE INSERT ON public.contact_submissions
  FOR EACH ROW EXECUTE FUNCTION public.contact_guard();

-- The browser may only add messages, and only these fields.
REVOKE ALL ON public.contact_submissions FROM anon, authenticated;
GRANT INSERT (name, email, category, message, created_at) ON public.contact_submissions TO anon, authenticated;
