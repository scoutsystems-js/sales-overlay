'use strict';
const {readAllPages,readMeetingContacts}=require('./hubspot-readonly-client');

// Manual sync only: a successful run is usable for one hour. Failures and
// interrupted runs never expose a prior snapshot as current.
function createHubSpotSyncService({store,provider,fetch:fetchImpl}) {
  async function access(teamId) {
    let current=await store.status(teamId);
    if (!current || current.state!=='active') throw new Error('hubspot_reconnect_required');
    if (!Number.isFinite(Date.parse(current.expires_at)) || Date.parse(current.expires_at)<=Date.now()+60000) {
      const claim=await store.claimRefresh(teamId,current.generation);
      let token;
      try {token=await provider.refresh(claim.refreshToken);} catch (_) {throw new Error('hubspot_reconnect_required');}
      if(token.portalId!==claim.portalId || !await store.finishRefresh(teamId,current.generation,claim.operation,{...token,refreshToken:token.refreshToken||claim.refreshToken,expiresAt:new Date(Date.now()+token.expiresIn*1000).toISOString()})) throw new Error('hubspot_reconnect_required');
      current=await store.status(teamId);
      if (!current || current.state!=='active' || current.portal_id!==token.portalId) throw new Error('hubspot_connection_changed');
    }
    const token=await store.readAccess(teamId,current.generation);
    if(token.portalId!==current.portal_id) throw new Error('hubspot_connection_changed');
    return {current,token};
  }
  async function sync(teamId) {
    const {current,token}=await access(teamId);
    const owners=(await store.ownerIds(teamId)).slice().sort();
    if (!owners.length) throw new Error('hubspot_mapping_required');
    const operation=await store.startSync(teamId,current,owners);
    try {
      const opts={fetch:fetchImpl,accessToken:token.accessToken};
      const contacts=await readAllPages({...opts,object:'contacts'});
      const all=await readAllPages({...opts,object:'meetings'});
      const allowed=new Set(owners),meetings=all.filter(row=>allowed.has(row.properties?.hubspot_owner_id));
      if(meetings.length>500) throw new Error('hubspot_evidence_too_large');
      const associations={};
      for(const meeting of meetings) associations[meeting.id]=await readMeetingContacts({...opts,meetingId:meeting.id});
      if(!await store.finishSync(teamId,current,owners,operation,{contacts,meetings,associations})) throw new Error('hubspot_connection_changed');
      return {state:'complete'};
    } catch (error) {try {await store.failSync(teamId,operation);} catch (_) {} throw error;}
  }
  async function current(teamId) {
    const connection=await store.status(teamId);
    if(!connection || connection.state!=='active') throw new Error('hubspot_reconnect_required');
    const owners=(await store.ownerIds(teamId)).slice().sort();
    if(!owners.length) throw new Error('hubspot_mapping_required');
    const snapshot=await store.readSnapshot(teamId,connection,owners);
    const [after,nowOwners]=await Promise.all([store.status(teamId),store.ownerIds(teamId)]);
    if (!after || after.generation!==connection.generation || after.binding_id!==connection.binding_id || nowOwners.slice().sort().join('\0')!==owners.join('\0')) throw new Error('hubspot_connection_changed');
    return {...snapshot,owners};
  }
  return {sync,current,access};
}
module.exports={createHubSpotSyncService};
