'use strict';
const {readAllPages,readMeetingContacts}=require('./hubspot-readonly-client');

// Never use a manager's snapshot for a shared closer. HubSpot applies the
// signed-in user's permissions to every request made with their own token.
function createCloserReader({store,provider,fetch}) {
  async function access(team,user) {
    let current=await store.readCloserAccess(team,user,true);
    if(Number.isFinite(Date.parse(current.expiresAt)) && Date.parse(current.expiresAt)<=Date.now()+60000) {
      const claim=await store.claimCloserRefresh(team,user,current.generation);
      const token=await provider.refresh(claim.refreshToken);
      if(token.portalId!==claim.portalId) throw new Error('hubspot_reconnect');
      const identity=await provider.identity(token.accessToken,token.portalId);
      if(identity.userId!==claim.hubUserId || !await store.finishCloserRefresh(team,user,current.generation,claim,{...token,refreshToken:token.refreshToken || claim.refreshToken,expiresAt:new Date(Date.now()+token.expiresIn*1000).toISOString()})) throw new Error('hubspot_reconnect');
      current=await store.readCloserAccess(team,user);
    }
    return current;
  }
  return {access,async read(team,user) {
    const before=await access(team,user);
    const options={accessToken:before.accessToken,fetch};
    const contacts=await readAllPages({...options,object:'contacts'});
    const all=await readAllPages({...options,object:'meetings'});
    const meetings=all.filter(row=>row.properties?.hubspot_owner_id===before.ownerId);
    if(meetings.length>500) throw new Error('hubspot_evidence_too_large');
    const associations={};
    for(const meeting of meetings) associations[meeting.id]=await readMeetingContacts({...options,meetingId:meeting.id});
    const after=await store.readCloserAccess(team,user);
    if(before.generation!==after.generation || before.ownerId!==after.ownerId) throw new Error('hubspot_connection_changed');
    return {data:{contacts,meetings,associations},owners:[before.ownerId],generation:before.generation,completedAt:new Date().toISOString()};
  }};
}
module.exports={createCloserReader};
