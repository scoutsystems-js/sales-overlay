-- Binding identity changes on each install/disconnect, but not token refresh.
alter table public.hubspot_team_connections add column binding_id uuid not null default gen_random_uuid();
create function public.hubspot_rotate_binding() returns trigger language plpgsql security invoker set search_path = '' as $$
begin new.binding_id=gen_random_uuid(); return new; end $$;
create trigger hubspot_binding_changed before update of portal_id on public.hubspot_team_connections
  for each row execute function public.hubspot_rotate_binding();
revoke all on function public.hubspot_rotate_binding() from public, anon, authenticated;

-- Team-owned selection of HubSpot owner IDs, confirmed by an active admin.
create table public.hubspot_team_owners (
  team_id uuid not null references public.hubspot_team_connections(team_id) on delete cascade,
  portal_id text not null check (portal_id ~ '^[0-9]+$'),
  binding_id uuid not null,
  owner_id text not null check (owner_id ~ '^[0-9]+$'),
  primary key (team_id, owner_id)
);
alter table public.hubspot_team_owners enable row level security;
revoke all on public.hubspot_team_owners from public, anon, authenticated;
grant all on public.hubspot_team_owners to service_role;

create function public.hubspot_set_team_owners(p_team uuid, p_generation uuid, p_portal text, p_owner_ids text[])
returns boolean language plpgsql security invoker set search_path = '' as $$
declare current_binding uuid;
begin
  perform 1 from public.user_profiles where user_id = p_team and active is true and role in ('user','manager','owner') for update;
  if not found then return false; end if;
  select binding_id into current_binding from public.hubspot_team_connections where team_id=p_team and generation=p_generation
    and portal_id=p_portal and state='active' for update;
  if not found then return false; end if;
  if p_owner_ids is null or cardinality(p_owner_ids)>500 or exists (select 1 from unnest(p_owner_ids) id where id is null or id !~ '^[0-9]+$')
      or cardinality(p_owner_ids)<>(select count(distinct id) from unnest(p_owner_ids) id) then return false; end if;
  delete from public.hubspot_team_owners where team_id=p_team;
  insert into public.hubspot_team_owners(team_id,portal_id,binding_id,owner_id) select p_team,p_portal,current_binding,id from unnest(p_owner_ids) id;
  return true;
end $$;
revoke all on function public.hubspot_set_team_owners(uuid,uuid,text,text[]) from public, anon, authenticated;
grant execute on function public.hubspot_set_team_owners(uuid,uuid,text,text[]) to service_role;
