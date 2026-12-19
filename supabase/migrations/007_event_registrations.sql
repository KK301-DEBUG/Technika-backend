create table public.event_registrations (
  user_id uuid not null references auth.users (id) on delete cascade,
  event_id text not null check (event_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  status text not null default 'confirmed' check (status = 'confirmed'),
  created_at timestamptz not null default now(),
  primary key (user_id, event_id)
);

alter table public.event_registrations enable row level security;

revoke all on public.event_registrations from anon, authenticated;
grant select, insert on public.event_registrations to service_role;
