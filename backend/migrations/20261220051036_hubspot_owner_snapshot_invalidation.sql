-- Old snapshots may contain account-wide contacts. Block them without deleting
-- ciphertext; each owner mapping mutation also invalidates any in-flight sync.
update public.hubspot_sync_snapshots set state='failed',completed_at=null;
create function public.hubspot_invalidate_owner_snapshot() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
  -- A parent connection being deleted has already made its children unusable.
  -- Avoid touching sibling rows during its cascading account deletion.
  if tg_op='DELETE' and not exists(select 1 from public.hubspot_team_connections where team_id=old.team_id) then return null; end if;
  if tg_op in ('DELETE','UPDATE') then
    update public.hubspot_team_connections set generation=gen_random_uuid() where team_id=old.team_id;
    update public.hubspot_sync_snapshots set state='failed',completed_at=null where team_id=old.team_id;
  end if;
  if tg_op in ('INSERT','UPDATE') then
    update public.hubspot_team_connections set generation=gen_random_uuid() where team_id=new.team_id;
    update public.hubspot_sync_snapshots set state='failed',completed_at=null where team_id=new.team_id;
  end if;
  return null;
end $$;
create trigger hubspot_owner_snapshot_invalidation after insert or update or delete on public.hubspot_team_owners
for each row execute function public.hubspot_invalidate_owner_snapshot();
revoke all on function public.hubspot_invalidate_owner_snapshot() from public,anon,authenticated;
