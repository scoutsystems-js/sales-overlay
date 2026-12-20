-- Atomic, server-only snapshots. An attempted sync immediately stops the prior
-- snapshot being presented as current; a failed or interrupted run stays visible.
create table public.hubspot_sync_snapshots (
  team_id uuid primary key references public.hubspot_team_connections(team_id) on delete cascade,
  portal_id text not null,
  binding_id uuid not null,
  generation uuid not null,
  owner_ids text[] not null,
  operation_id uuid not null,
  state text not null check (state in ('syncing','complete','failed')),
  snapshot_ciphertext text,
  completed_at timestamptz,
  check ((state='complete' and snapshot_ciphertext is not null and completed_at is not null) or state<>'complete')
);
alter table public.hubspot_sync_snapshots enable row level security;
revoke all on public.hubspot_sync_snapshots from public, anon, authenticated;
grant all on public.hubspot_sync_snapshots to service_role;

create function public.hubspot_start_sync(p_team uuid,p_generation uuid,p_portal text,p_binding uuid,p_owners text[],p_operation uuid)
returns boolean language plpgsql security invoker set search_path='' as $$
declare owners text[];
begin
  perform 1 from public.user_profiles where user_id=p_team and active is true and role in ('user','manager','owner') for update;
  if not found then return false; end if;
  perform 1 from public.hubspot_team_connections where team_id=p_team and generation=p_generation and portal_id=p_portal and binding_id=p_binding and state='active' for update;
  if not found then return false; end if;
  select coalesce(array_agg(owner_id order by owner_id),array[]::text[]) into owners from public.hubspot_team_owners where team_id=p_team and portal_id=p_portal and binding_id=p_binding;
  if cardinality(owners)=0 or owners is distinct from p_owners then return false; end if;
  insert into public.hubspot_sync_snapshots(team_id,portal_id,binding_id,generation,owner_ids,operation_id,state)
    values(p_team,p_portal,p_binding,p_generation,owners,p_operation,'syncing')
    on conflict(team_id) do update set portal_id=excluded.portal_id,binding_id=excluded.binding_id,generation=excluded.generation,
      owner_ids=excluded.owner_ids,operation_id=excluded.operation_id,state='syncing',snapshot_ciphertext=null,completed_at=null;
  return true;
end $$;

create function public.hubspot_finish_sync(p_team uuid,p_generation uuid,p_portal text,p_binding uuid,p_owners text[],p_operation uuid,p_ciphertext text)
returns boolean language plpgsql security invoker set search_path='' as $$
declare owners text[]; n integer;
begin
  perform 1 from public.user_profiles where user_id=p_team and active is true and role in ('user','manager','owner') for update;
  if not found then return false; end if;
  perform 1 from public.hubspot_team_connections where team_id=p_team and generation=p_generation and portal_id=p_portal and binding_id=p_binding and state='active' for update;
  if not found then return false; end if;
  select coalesce(array_agg(owner_id order by owner_id),array[]::text[]) into owners from public.hubspot_team_owners where team_id=p_team and portal_id=p_portal and binding_id=p_binding;
  if owners is distinct from p_owners or cardinality(owners)=0 or p_ciphertext is null then return false; end if;
  update public.hubspot_sync_snapshots set state='complete',snapshot_ciphertext=p_ciphertext,completed_at=clock_timestamp()
    where team_id=p_team and generation=p_generation and portal_id=p_portal and binding_id=p_binding and operation_id=p_operation and state='syncing';
  get diagnostics n=row_count; return n=1;
end $$;

create function public.hubspot_fail_sync(p_team uuid,p_operation uuid)
returns boolean language plpgsql security invoker set search_path='' as $$
declare n integer;
begin
  update public.hubspot_sync_snapshots set state='failed',snapshot_ciphertext=null,completed_at=null where team_id=p_team and operation_id=p_operation and state='syncing';
  get diagnostics n=row_count; return n=1;
end $$;
revoke all on function public.hubspot_start_sync(uuid,uuid,text,uuid,text[],uuid),public.hubspot_finish_sync(uuid,uuid,text,uuid,text[],uuid,text),public.hubspot_fail_sync(uuid,uuid) from public,anon,authenticated;
grant execute on function public.hubspot_start_sync(uuid,uuid,text,uuid,text[],uuid),public.hubspot_finish_sync(uuid,uuid,text,uuid,text[],uuid,text),public.hubspot_fail_sync(uuid,uuid) to service_role;
