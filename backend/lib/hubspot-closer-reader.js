'use strict';
const {readScopedEvidence}=require('./hubspot-scoped-evidence');

// Never use a manager's snapshot for a shared closer. Requests use the closer's
// token and Scout filters by the verified owner; provider behavior needs pilot verification.
function createCloserReader({store,provider,fetch,validateActor=async()=>{throw Error('hubspot_forbidden');}}) {
  async function access(team,user) {
    const initialContext=await validateActor(team,user);
    let current=await store.readCloserAccess(team,user,true);
    if(Number.isFinite(Date.parse(current.expiresAt)) && Date.parse(current.expiresAt)<=Date.now()+60000) {
      const claim=await store.claimCloserRefresh(team,user,current.generation);
      await validateActor(team,user);const token=await provider.refresh(claim.refreshToken);
      if(token.portalId!==claim.portalId) throw new Error('hubspot_reconnect');
      const identity=await provider.identity(token.accessToken,token.portalId);
      await validateActor(team,user);
      if(identity.userId!==claim.hubUserId || !await store.finishCloserRefresh(team,user,current.generation,claim,{...token,refreshToken:token.refreshToken || claim.refreshToken,expiresAt:new Date(Date.now()+token.expiresIn*1000).toISOString()})) throw new Error('hubspot_reconnect');
      const prior=current;current=await store.readCloserAccess(team,user);
      if(current.teamGeneration!==prior.teamGeneration||current.bindingId!==prior.bindingId||current.portalId!==prior.portalId)throw Error('hubspot_connection_changed');
    }
    const finalContext=await validateActor(team,user);
    if(JSON.stringify(finalContext)!==JSON.stringify(initialContext))throw Error('hubspot_connection_changed');
    return {...current,profileContext:finalContext};
  }
  return {access,async read(team,user) {
    const before=await access(team,user);
    const beforeRequest=async()=>{const context=await validateActor(team,user);const now=await store.readCloserAccess(team,user);if(JSON.stringify(context)!==JSON.stringify(before.profileContext)||now.generation!==before.generation||now.ownerId!==before.ownerId||now.teamGeneration!==before.teamGeneration||now.bindingId!==before.bindingId||now.portalId!==before.portalId)throw Error('hubspot_connection_changed');};
    const data=await readScopedEvidence({accessToken:before.accessToken,fetch,ownerIds:[before.ownerId],beforeRequest});
    await beforeRequest();
    return {data,owners:[before.ownerId],generation:before.generation,teamGeneration:before.teamGeneration,bindingId:before.bindingId,completedAt:new Date().toISOString()};
  }};
}
module.exports={createCloserReader};
