-- Event tickets that include accommodation (Youth Parliament): entry = 'stay'.
ALTER TABLE public.event_registrations DROP CONSTRAINT IF EXISTS event_registrations_entry_check;
ALTER TABLE public.event_registrations ADD CONSTRAINT event_registrations_entry_check
  CHECK (entry IN ('solo', 'team', 'stay'));

-- Everyone with a paid stay, from both tickets. Export this, not
-- accommodation_registrations. Personal details: not readable by site users.
CREATE OR REPLACE VIEW public.accommodation_export WITH (security_invoker = true) AS
  SELECT 'Accommodation' AS ticket, full_name AS name, email, phone, college, preferences,
         eventrr_booking_id, registered_at
  FROM public.accommodation_registrations
  WHERE payment_status = 'confirmed'
  UNION ALL
  SELECT 'Youth Parliament + Accommodation', name, email, phone, college, NULL,
         eventrr_booking_id, registered_at
  FROM public.event_registrations
  WHERE event_slug = 'youth-parliament' AND entry = 'stay' AND status = 'confirmed';

REVOKE ALL ON public.accommodation_export FROM anon, authenticated;
GRANT SELECT ON public.accommodation_export TO service_role;
