-- Public checkout records and the paid, one-time 30-day history entitlement.
alter table public.company_billing
  add column if not exists backdate_closer_seats integer not null default 0 check (backdate_closer_seats between 0 and 500),
  add column if not exists backdate_assigned_seats integer not null default 0 check (backdate_assigned_seats between 0 and 500);

alter table public.company_billing drop constraint if exists company_billing_backdate_assignment_check;
alter table public.company_billing add constraint company_billing_backdate_assignment_check check (backdate_assigned_seats <= backdate_closer_seats);

create table if not exists public.checkout_intents (
  id uuid primary key default gen_random_uuid(),
  stripe_checkout_session_id text unique,
  email text not null, first_name text not null, last_name text not null,
  plan text not null check (plan in ('single', 'team')),
  closer_seats integer not null check (closer_seats between 1 and 500),
  manager_seats integer not null check (manager_seats between 0 and 100),
  backdate_closer_seats integer not null default 0 check (backdate_closer_seats between 0 and 500),
  status text not null default 'checkout_started' check (status in ('checkout_started', 'paid', 'fulfilled', 'failed')),
  fulfilled_user_id uuid references public.user_profiles(user_id) on delete set null,
  created_at timestamptz not null default now(), fulfilled_at timestamptz
);

create table if not exists public.backdate_entitlements (
  user_id uuid primary key references public.user_profiles(user_id) on delete cascade,
  company_head_id uuid references public.user_profiles(user_id) on delete cascade,
  source text not null check (source in ('single_purchase', 'team_purchase')),
  purchased_at timestamptz not null default now(), used_at timestamptz
);

alter table public.checkout_intents enable row level security;
alter table public.backdate_entitlements enable row level security;
revoke all on table public.checkout_intents from anon, authenticated;
revoke all on table public.backdate_entitlements from anon, authenticated;

-- Zoom stores the exact first-sync floor because it has no sync-window picker.
alter table public.call_connections add column if not exists initial_history_from timestamptz;

alter table public.fathom_connections drop constraint if exists fathom_connections_sync_window_check;
alter table public.fathom_connections add constraint fathom_connections_sync_window_check
  check (sync_window is null or sync_window in ('none', '30d', '90d', 'all'));
