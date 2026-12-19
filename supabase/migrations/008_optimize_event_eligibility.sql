-- The backend verifies BIT Patna email ownership through Supabase Auth.
-- These functions accept that result only from the service role.
create function public.has_confirmed_event_pass(registrant_id uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1
    from public.alumni_registrations
    where user_id = registrant_id and payment_status = 'confirmed'
  ) or exists (
    select 1
    from public.delegate_registrations as registration
    left join public.delegate_groups as delegate_group
      on delegate_group.room_id = registration.room_id
    where registration.user_id = registrant_id
      and (
        (registration.kind = 'solo' and registration.payment_status = 'confirmed')
        or (registration.kind = 'group' and delegate_group.payment_status = 'confirmed')
      )
  );
$$;

create function public.get_free_event_registration_status(registrant_id uuid, verified_bit_student boolean)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'eligible', case when verified_bit_student then true else public.has_confirmed_event_pass(registrant_id) end,
    'events', coalesce(jsonb_object_agg(event_id, status), '{}'::jsonb)
  )
  from public.event_registrations
  where user_id = registrant_id;
$$;

create function public.register_free_event(registrant_id uuid, published_event_id text, verified_bit_student boolean)
returns boolean
language sql
set search_path = ''
as $$
  with eligibility as (
    select case when verified_bit_student then true else public.has_confirmed_event_pass(registrant_id) end as eligible
  ), registration as (
    insert into public.event_registrations (user_id, event_id)
    select registrant_id, published_event_id
    from eligibility
    where eligible
    on conflict (user_id, event_id) do nothing
  )
  select eligible from eligibility;
$$;

revoke execute on function public.has_confirmed_event_pass(uuid) from public, anon, authenticated;
revoke execute on function public.get_free_event_registration_status(uuid, boolean) from public, anon, authenticated;
revoke execute on function public.register_free_event(uuid, text, boolean) from public, anon, authenticated;

grant execute on function public.has_confirmed_event_pass(uuid) to service_role;
grant execute on function public.get_free_event_registration_status(uuid, boolean) to service_role;
grant execute on function public.register_free_event(uuid, text, boolean) to service_role;
