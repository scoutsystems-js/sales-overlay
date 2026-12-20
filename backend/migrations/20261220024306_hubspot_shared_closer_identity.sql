-- A closer proves their own HubSpot identity; the team's installation remains
-- the single portal connection. Primary manager membership is required.
create table public.hubspot_closer_identity (
  user_id uuid primary key references auth.users(id) on delete cascade,
  team_id uuid not null references public.hubspot_team_connections(team_id) on delete cascade,
  portal_id text not null check (portal_id ~ '^[0-9]+$'),
  binding_id uuid not null,
  owner_id text not null check (owner_id ~ '^[0-9]+$'),
  hub_user_id text not null check (hub_user_id ~ '^[0-9]+$'),
  access_ciphertext text not null,
  refresh_ciphertext text not null,
  refresh_operation uuid,
  expires_at timestamptz not null,
  token_generation uuid not null default gen_random_uuid(),
  unique(team_id,owner_id)
);
alter table public.hubspot_closer_identity enable row level security;
revoke all on public.hubspot_closer_identity from public,anon,authenticated;
grant all on public.hubspot_closer_identity to service_role;

create function public.hubspot_bind_closer(p_team uuid,p_user uuid,p_state_hash text,p_browser_hash text,p_portal text,p_owner text,p_hub_user text,p_access text,p_refresh text,p_expires timestamptz)
returns boolean language plpgsql security invoker set search_path='' as $$
declare connection public.hubspot_team_connections%rowtype; oauth public.hubspot_oauth_states%rowtype;
begin
  perform 1 from public.user_profiles where user_id=p_user and active is true and role='user' and managed_by=p_team for update;
  if not found then return false; end if;
  perform 1 from public.user_profiles where user_id=p_team and active is true and role in ('manager','owner') for update;
  if not found then return false; end if;
  select * into connection from public.hubspot_team_connections where team_id=p_team and portal_id=p_portal and state='active' for update;
  if not found then return false; end if;
  select * into oauth from public.hubspot_oauth_states where state_hash=p_state_hash and browser_hash=p_browser_hash and actor_id=p_user and team_id=p_team for update;
  if not found or oauth.generation<>connection.generation or oauth.consumed_at is null or oauth.finalized_at is not null or oauth.expires_at<=clock_timestamp() then return false; end if;
  if p_access is null or p_refresh is null or p_hub_user is null or p_hub_user !~ '^[0-9]+$' or p_expires is null or p_expires<=clock_timestamp() then return false; end if;
  perform 1 from public.hubspot_team_owners where team_id=p_team and portal_id=p_portal and binding_id=connection.binding_id and owner_id=p_owner;
  if not found then return false; end if;
  insert into public.hubspot_closer_identity(user_id,team_id,portal_id,binding_id,owner_id,hub_user_id,access_ciphertext,refresh_ciphertext,expires_at)
    values(p_user,p_team,p_portal,connection.binding_id,p_owner,p_hub_user,p_access,p_refresh,p_expires)
    on conflict(user_id) do update set team_id=excluded.team_id,portal_id=excluded.portal_id,binding_id=excluded.binding_id,owner_id=excluded.owner_id,hub_user_id=excluded.hub_user_id,access_ciphertext=excluded.access_ciphertext,refresh_ciphertext=excluded.refresh_ciphertext,expires_at=excluded.expires_at,refresh_operation=null,token_generation=gen_random_uuid();
  update public.hubspot_oauth_states set finalized_at=clock_timestamp() where state_hash=p_state_hash;
  return true;
exception when unique_violation then return false;
end $$;
revoke all on function public.hubspot_bind_closer(uuid,uuid,text,text,text,text,text,text,text,timestamptz) from public,anon,authenticated;
grant execute on function public.hubspot_bind_closer(uuid,uuid,text,text,text,text,text,text,text,timestamptz) to service_role;

-- Atomic claims prevent simultaneous refreshes and replacement/disconnect races.
create function public.hubspot_claim_closer_refresh(p_team uuid,p_user uuid,p_generation uuid,p_operation uuid)
returns table(portal_id text,hub_user_id text,refresh_ciphertext text) language sql security invoker set search_path='' as $$
  update public.hubspot_closer_identity i set refresh_operation=p_operation
  where i.team_id=p_team and i.user_id=p_user and i.token_generation=p_generation and i.refresh_operation is null
  returning i.portal_id,i.hub_user_id,i.refresh_ciphertext
$$;
create function public.hubspot_finish_closer_refresh(p_team uuid,p_user uuid,p_generation uuid,p_operation uuid,p_portal text,p_hub_user text,p_access text,p_refresh text,p_expires timestamptz)
returns boolean language plpgsql security invoker set search_path='' as $$
begin
  if p_access is null or p_refresh is null or p_expires is null or p_expires<=clock_timestamp() then return false; end if;
  update public.hubspot_closer_identity i set access_ciphertext=p_access,refresh_ciphertext=p_refresh,expires_at=p_expires,refresh_operation=null,token_generation=gen_random_uuid()
  where i.team_id=p_team and i.user_id=p_user and i.token_generation=p_generation and i.refresh_operation=p_operation and i.portal_id=p_portal and i.hub_user_id=p_hub_user
    and exists(select 1 from public.hubspot_team_connections c where c.team_id=i.team_id and c.portal_id=i.portal_id and c.binding_id=i.binding_id and c.state='active')
    and exists(select 1 from public.user_profiles u where u.user_id=i.user_id and u.active is true and u.role='user' and u.managed_by=i.team_id)
    and exists(select 1 from public.hubspot_team_owners o where o.team_id=i.team_id and o.portal_id=i.portal_id and o.binding_id=i.binding_id and o.owner_id=i.owner_id);
  return found;
end $$;
revoke all on function public.hubspot_claim_closer_refresh(uuid,uuid,uuid,uuid),public.hubspot_finish_closer_refresh(uuid,uuid,uuid,uuid,text,text,text,text,timestamptz) from public,anon,authenticated;
grant execute on function public.hubspot_claim_closer_refresh(uuid,uuid,uuid,uuid),public.hubspot_finish_closer_refresh(uuid,uuid,uuid,uuid,text,text,text,text,timestamptz) to service_role;
