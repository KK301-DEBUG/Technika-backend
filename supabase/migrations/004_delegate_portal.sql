-- Copied verbatim from the frontend repo (Technika-27, feat/delegate-portal):
--   supabase/migrations/20261209000001_delegate_portal.sql
-- Idempotent: safe to run whichever repo applies it first. Keep both in sync.

-- Delegate portal storage (Technika '27).
--
-- Writes are made ONLY by the delegate backend using the service-role key:
-- it verifies the Supabase JWT, refuses BIT Patna students (offline pass),
-- computes the fee, creates/joins/deletes rooms and records verified payments.
-- The browser may read only the signed-in user's own rows (used to recover a
-- group room when the status endpoint briefly reports none).

create table if not exists public.delegate_groups (
  room_id         text primary key check (room_id ~ '^[A-Za-z0-9]{15}$'),
  owner_id        uuid not null references auth.users (id) on delete cascade,
  payment_status  text not null default 'none'
                  check (payment_status in ('none', 'pending', 'confirmed', 'failed')),
  payment_reference text,
  amount_paise    integer check (amount_paise is null or amount_paise >= 0),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create table if not exists public.delegate_registrations (
  user_id         uuid primary key references auth.users (id) on delete cascade,
  kind            text not null check (kind in ('solo', 'group')),
  room_id         text references public.delegate_groups (room_id) on delete cascade,
  role            text check (role in ('owner', 'member')),
  name            text not null check (char_length(name) between 2 and 120),
  email           text not null,
  phone           text not null check (char_length(regexp_replace(phone, '\D', '', 'g')) between 10 and 13),
  college         text not null check (char_length(college) between 2 and 120),
  payment_status  text not null default 'none'
                  check (payment_status in ('none', 'pending', 'confirmed', 'failed')),
  payment_reference text,
  amount_paise    integer check (amount_paise is null or amount_paise >= 0),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  -- Group rows carry a room and role; solo rows carry neither.
  constraint delegate_registrations_kind_shape check (
    (kind = 'group' and room_id is not null and role is not null)
    or (kind = 'solo' and room_id is null and role is null)
  )
);

create index if not exists delegate_registrations_room_id_idx
  on public.delegate_registrations (room_id);
create index if not exists delegate_groups_owner_id_idx
  on public.delegate_groups (owner_id);

-- Keep updated_at current on every write.
create or replace function public.delegate_touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists delegate_groups_touch on public.delegate_groups;
create trigger delegate_groups_touch
  before update on public.delegate_groups
  for each row execute function public.delegate_touch_updated_at();

drop trigger if exists delegate_registrations_touch on public.delegate_registrations;
create trigger delegate_registrations_touch
  before update on public.delegate_registrations
  for each row execute function public.delegate_touch_updated_at();

alter table public.delegate_groups enable row level security;
alter table public.delegate_registrations enable row level security;

-- Read own registration.
drop policy if exists "delegate_registrations_select_own" on public.delegate_registrations;
create policy "delegate_registrations_select_own"
  on public.delegate_registrations
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

-- Read a room you belong to (as owner or member).
drop policy if exists "delegate_groups_select_member" on public.delegate_groups;
create policy "delegate_groups_select_member"
  on public.delegate_groups
  for select
  to authenticated
  using (
    owner_id = (select auth.uid())
    or exists (
      select 1
      from public.delegate_registrations r
      where r.room_id = delegate_groups.room_id
        and r.user_id = (select auth.uid())
    )
  );

-- No insert/update/delete policies: the browser can never write these tables.
revoke insert, update, delete on public.delegate_groups from anon, authenticated;
revoke insert, update, delete on public.delegate_registrations from anon, authenticated;
