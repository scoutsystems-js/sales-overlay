-- Server-owned epochs detect role, activation and assignment changes even if
-- a profile later returns to exactly its previous visible values.
create schema if not exists private_hubspot;
revoke all on schema private_hubspot from public,anon,authenticated;
create table public.hubspot_profile_revisions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  revision uuid not null default gen_random_uuid()
);
alter table public.hubspot_profile_revisions enable row level security;
revoke all on public.hubspot_profile_revisions from public,anon,authenticated;
grant select on public.hubspot_profile_revisions to service_role;
create function private_hubspot.bump_profile_revision() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if old.active is distinct from new.active or old.role is distinct from new.role or old.managed_by is distinct from new.managed_by then
    insert into public.hubspot_profile_revisions(user_id,revision) values(new.user_id,gen_random_uuid())
    on conflict(user_id) do update set revision=excluded.revision;
    -- A role/assignment ABA must invalidate all in-flight work that captured
    -- this team's generation, even if the profile later returns to its old role.
    update public.hubspot_team_connections set generation=gen_random_uuid() where team_id=new.user_id;
  end if;
  return new;
end $$;
revoke all on function private_hubspot.bump_profile_revision() from public,anon,authenticated;
create trigger hubspot_profile_revision after update of active,role,managed_by on public.user_profiles
for each row execute function private_hubspot.bump_profile_revision();

-- In the current narrow candidate only a current team manager/owner may
-- change team connection, owner selection, or snapshot state. A profile lock
-- serializes authorization with demotion/deactivation. No stored data is deleted.
create function private_hubspot.guard_team_write() returns trigger
language plpgsql security invoker set search_path='' as $$
declare key_id uuid;
begin
  key_id=case when tg_op='DELETE' then old.team_id else new.team_id end;
  if tg_table_name='hubspot_team_connections' and tg_op='UPDATE' then
    -- Permit only the private revision trigger's generation-only invalidation;
    -- never permit it to alter tokens, state, portal or any other column.
    if pg_catalog.pg_trigger_depth()>1
       and current_user=pg_catalog.pg_get_userbyid((select p.proowner from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace where n.nspname='private_hubspot' and p.proname='bump_profile_revision' and p.pronargs=0))
       and (pg_catalog.to_jsonb(new)-'generation')=(pg_catalog.to_jsonb(old)-'generation') then return new; end if;
  end if;
  perform 1 from public.user_profiles where user_id=key_id and active is true and role in ('manager','owner') for update;
  if not found then raise exception 'hubspot_role_forbidden'; end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;
revoke all on function private_hubspot.guard_team_write() from public,anon,authenticated;
create trigger hubspot_team_connection_role_guard before insert or update on public.hubspot_team_connections for each row execute function private_hubspot.guard_team_write();
-- Direct mapping deletes still hit the guarded connection update in the
-- invalidation trigger. Avoid a BEFORE DELETE guard on cascading account purge.
create trigger hubspot_team_owner_role_guard before insert or update on public.hubspot_team_owners for each row execute function private_hubspot.guard_team_write();
create trigger hubspot_snapshot_role_guard before insert or update on public.hubspot_sync_snapshots for each row execute function private_hubspot.guard_team_write();
