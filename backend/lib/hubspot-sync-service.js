'use strict';
const {readScopedEvidence}=require('./hubspot-scoped-evidence');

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
  async function sync(teamId,authorize=async()=>{}) {
    await authorize();
    const {current,token}=await access(teamId);
    const owners=(await store.ownerIds(teamId)).slice().sort();
    if (!owners.length) throw new Error('hubspot_mapping_required');
    const operation=await store.startSync(teamId,current,owners);
    try {
      const beforeRequest=async()=>{await authorize();const [now,ids]=await Promise.all([store.status(teamId),store.ownerIds(teamId)]);if(!now||now.state!=='active'||now.generation!==current.generation||now.binding_id!==current.binding_id||ids.slice().sort().join('\0')!==owners.join('\0'))throw Error('hubspot_connection_changed');};
      const data=await readScopedEvidence({fetch:fetchImpl,accessToken:token.accessToken,ownerIds:owners,beforeRequest});
      await authorize();if(!await store.finishSync(teamId,current,owners,operation,data)) throw new Error('hubspot_connection_changed');
      return {state:'indexed_may_lag'};
    } catch (error) {try {await store.failSync(teamId,operation);} catch (_) {} throw error;}
  }
  async function current(teamId) {
    const connection=await store.status(teamId);
    if(!connection || connection.state!=='active') throw new Error('hubspot_reconnect_required');
    const owners=(await store.ownerIds(teamId)).slice().sort();
    if(!owners.length) throw new Error('hubspot_mapping_required');
    const snapshot=await store.readSnapshot(teamId,connection,owners);
    if(snapshot?.data?.coverage!=='indexed_may_lag') throw new Error('hubspot_sync_not_current');
    const [after,nowOwners]=await Promise.all([store.status(teamId),store.ownerIds(teamId)]);
    if (!after || after.generation!==connection.generation || after.binding_id!==connection.binding_id || nowOwners.slice().sort().join('\0')!==owners.join('\0')) throw new Error('hubspot_connection_changed');
    return {...snapshot,owners};
  }
  return {sync,current,access};
}
module.exports={createHubSpotSyncService};
