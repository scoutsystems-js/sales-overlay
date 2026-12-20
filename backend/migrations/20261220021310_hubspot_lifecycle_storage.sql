-- Server-only, unwired HubSpot lifecycle. Team IDs are Scout board-owner IDs.
-- Authorization of the acting user remains the responsibility of future routes.
create table public.hubspot_team_connections (
  team_id uuid primary key references auth.users(id) on delete cascade,
  generation uuid not null default gen_random_uuid(),
  portal_id text unique check (portal_id ~ '^[0-9]+$'),
  state text not null default 'disconnected' check (state in ('disconnected', 'active', 'refreshing')),
  access_ciphertext text,
  refresh_ciphertext text,
  expires_at timestamptz,
  refresh_operation uuid,
  check ((state = 'disconnected' and portal_id is null and access_ciphertext is null and refresh_ciphertext is null and expires_at is null and refresh_operation is null)
      or (state = 'active' and portal_id is not null and access_ciphertext is not null and refresh_ciphertext is not null and expires_at is not null and refresh_operation is null)
      or (state = 'refreshing' and portal_id is not null and access_ciphertext is not null and refresh_ciphertext is not null and expires_at is not null and refresh_operation is not null))
);

create table public.hubspot_oauth_states (
  state_hash text primary key check (state_hash ~ '^[0-9a-f]{64}$'),
  browser_hash text not null check (browser_hash ~ '^[0-9a-f]{64}$'),
  team_id uuid not null references public.hubspot_team_connections(team_id) on delete cascade,
  actor_id uuid not null references auth.users(id) on delete cascade,
  generation uuid not null,
  expires_at timestamptz not null default (clock_timestamp() + interval '10 minutes'),
  consumed_at timestamptz,
  finalized_at timestamptz
);
alter table public.hubspot_team_connections enable row level security;
alter table public.hubspot_oauth_states enable row level security;
revoke all on public.hubspot_team_connections, public.hubspot_oauth_states from public, anon, authenticated;
grant all on public.hubspot_team_connections, public.hubspot_oauth_states to service_role;

-- All functions are invoker rights. The server must perform fresh actor/team
-- authorization; service_role bypasses RLS and must never be exposed to clients.
create function public.hubspot_begin(p_team uuid, p_actor uuid, p_state_hash text, p_browser_hash text)
returns void language plpgsql security invoker set search_path = '' as $$
declare g uuid;
begin
  insert into public.hubspot_team_connections(team_id) values (p_team) on conflict do nothing;
  select generation into strict g from public.hubspot_team_connections where team_id = p_team for update;
  insert into public.hubspot_oauth_states(state_hash, browser_hash, team_id, actor_id, generation)
    values (p_state_hash, p_browser_hash, p_team, p_actor, g);
end $$;

create function public.hubspot_consume(p_team uuid, p_actor uuid, p_state_hash text, p_browser_hash text)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare n integer;
begin
  update public.hubspot_oauth_states s set consumed_at = clock_timestamp()
    where s.team_id = p_team and s.actor_id = p_actor and s.state_hash = p_state_hash
      and s.browser_hash = p_browser_hash and s.consumed_at is null and s.expires_at > clock_timestamp()
      and exists (select 1 from public.hubspot_team_connections c where c.team_id = s.team_id and c.generation = s.generation);
  get diagnostics n = row_count;
  return n = 1;
end $$;

create function public.hubspot_bind(p_team uuid, p_actor uuid, p_state_hash text, p_browser_hash text,
  p_portal text, p_access text, p_refresh text, p_expires timestamptz)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare g uuid; current_state text; s public.hubspot_oauth_states%rowtype;
begin
  -- A fresh role check is locked until binding commits, so deactivation and
  -- role changes cannot race a successful connection write.
  perform 1 from public.user_profiles where user_id = p_actor and user_id = p_team
    and active is true and role in ('user', 'manager', 'owner') for update;
  if not found then return false; end if;
  select generation, state into g, current_state from public.hubspot_team_connections where team_id = p_team for update;
  if not found or current_state = 'refreshing' then return false; end if;
  select * into s from public.hubspot_oauth_states where state_hash = p_state_hash and team_id = p_team
    and actor_id = p_actor and browser_hash = p_browser_hash for update;
  if not found or s.generation <> g or s.consumed_at is null or s.finalized_at is not null
      or s.expires_at <= clock_timestamp() or p_expires <= clock_timestamp()
      or p_portal !~ '^[0-9]+$' or p_access is null or p_refresh is null then return false; end if;
  update public.hubspot_team_connections set portal_id = p_portal, access_ciphertext = p_access,
    refresh_ciphertext = p_refresh, expires_at = p_expires, state = 'active',
    refresh_operation = null, generation = gen_random_uuid() where team_id = p_team;
  update public.hubspot_oauth_states set finalized_at = clock_timestamp() where state_hash = p_state_hash;
  return true;
exception when unique_violation then return false;
end $$;

create function public.hubspot_claim_refresh(p_team uuid, p_generation uuid, p_operation uuid)
returns table(portal_id text, refresh_ciphertext text) language plpgsql security invoker set search_path = '' as $$
begin
  return query update public.hubspot_team_connections c set state = 'refreshing', refresh_operation = p_operation
    where c.team_id = p_team and c.generation = p_generation and c.state = 'active'
    returning c.portal_id, c.refresh_ciphertext;
end $$;

create function public.hubspot_finish_refresh(p_team uuid, p_generation uuid, p_operation uuid,
  p_portal text, p_access text, p_refresh text, p_expires timestamptz)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare n integer;
begin
  perform 1 from public.user_profiles where user_id = p_team and active is true and role in ('user', 'manager', 'owner') for update;
  if not found then return false; end if;
  update public.hubspot_team_connections c set state = 'active', refresh_operation = null,
    access_ciphertext = p_access, refresh_ciphertext = p_refresh, expires_at = p_expires, generation = gen_random_uuid()
    where c.team_id = p_team and c.generation = p_generation and c.refresh_operation = p_operation
      and c.portal_id = p_portal and c.state = 'refreshing' and p_expires > clock_timestamp()
      and p_access is not null and p_refresh is not null;
  get diagnostics n = row_count;
  return n = 1;
end $$;

create function public.hubspot_disconnect(p_team uuid, p_generation uuid)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare n integer;
begin
  perform 1 from public.user_profiles where user_id = p_team and active is true and role in ('user', 'manager', 'owner') for update;
  if not found then return false; end if;
  update public.hubspot_team_connections c set state = 'disconnected', portal_id = null,
    access_ciphertext = null, refresh_ciphertext = null, expires_at = null, refresh_operation = null,
    generation = gen_random_uuid() where c.team_id = p_team and c.generation = p_generation;
  get diagnostics n = row_count;
  return n = 1;
end $$;

revoke all on function public.hubspot_begin(uuid,uuid,text,text), public.hubspot_consume(uuid,uuid,text,text),
  public.hubspot_bind(uuid,uuid,text,text,text,text,text,timestamptz), public.hubspot_claim_refresh(uuid,uuid,uuid),
  public.hubspot_finish_refresh(uuid,uuid,uuid,text,text,text,timestamptz), public.hubspot_disconnect(uuid,uuid)
  from public, anon, authenticated;
grant execute on function public.hubspot_begin(uuid,uuid,text,text), public.hubspot_consume(uuid,uuid,text,text),
  public.hubspot_bind(uuid,uuid,text,text,text,text,text,timestamptz), public.hubspot_claim_refresh(uuid,uuid,uuid),
  public.hubspot_finish_refresh(uuid,uuid,uuid,text,text,text,timestamptz), public.hubspot_disconnect(uuid,uuid)
  to service_role;
