-- Recovery invalidates the outstanding operation without reusing a token that
-- may already have rotated. Cancellation leaves the existing binding blocked.
create function public.hubspot_begin_recovery(p_team uuid,p_actor uuid,p_generation uuid,p_state_hash text,p_browser_hash text)
returns boolean language plpgsql security invoker set search_path='' as $$
declare g uuid;
begin
  perform 1 from public.user_profiles where user_id=p_team and user_id=p_actor and active is true and role in ('user','manager','owner') for update;
  if not found then return false; end if;
  update public.hubspot_team_connections set generation=gen_random_uuid(),refresh_operation=gen_random_uuid()
    where team_id=p_team and generation=p_generation and state='refreshing' returning generation into g;
  if not found then return false; end if;
  insert into public.hubspot_oauth_states(state_hash,browser_hash,team_id,actor_id,generation) values(p_state_hash,p_browser_hash,p_team,p_actor,g);
  return true;
end $$;
revoke all on function public.hubspot_begin_recovery(uuid,uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.hubspot_begin_recovery(uuid,uuid,uuid,text,text) to service_role;

-- A recovery must return to the same portal. A fresh binding intentionally
-- requires owner selection and shared-closer identities to be revalidated.
create or replace function public.hubspot_bind(p_team uuid,p_actor uuid,p_state_hash text,p_browser_hash text,p_portal text,p_access text,p_refresh text,p_expires timestamptz)
returns boolean language plpgsql security invoker set search_path='' as $$
declare g uuid; current_state text; current_portal text; s public.hubspot_oauth_states%rowtype;
begin
  perform 1 from public.user_profiles where user_id=p_actor and user_id=p_team and active is true and role in ('user','manager','owner') for update;
  if not found then return false; end if;
  select generation,state,portal_id into g,current_state,current_portal from public.hubspot_team_connections where team_id=p_team for update;
  if not found or (current_state='refreshing' and current_portal is distinct from p_portal) then return false; end if;
  select * into s from public.hubspot_oauth_states where state_hash=p_state_hash and team_id=p_team and actor_id=p_actor and browser_hash=p_browser_hash for update;
  if not found or s.generation<>g or s.consumed_at is null or s.finalized_at is not null or s.expires_at<=clock_timestamp() or p_expires<=clock_timestamp() or p_portal !~ '^[0-9]+$' or p_access is null or p_refresh is null then return false; end if;
  update public.hubspot_team_connections set portal_id=p_portal,access_ciphertext=p_access,refresh_ciphertext=p_refresh,expires_at=p_expires,state='active',refresh_operation=null,generation=gen_random_uuid() where team_id=p_team;
  update public.hubspot_oauth_states set finalized_at=clock_timestamp() where state_hash=p_state_hash;
  return true;
exception when unique_violation then return false;
end $$;
revoke all on function public.hubspot_bind(uuid,uuid,text,text,text,text,text,timestamptz) from public,anon,authenticated;
grant execute on function public.hubspot_bind(uuid,uuid,text,text,text,text,text,timestamptz) to service_role;
