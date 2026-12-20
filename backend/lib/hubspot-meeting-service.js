'use strict';
const { readAllPages, readMeetingContacts } = require('./hubspot-readonly-client');
const { meetingEvidence } = require('./hubspot-meeting-evidence');

// On-demand reads only. Owner mappings must be loaded from authoritative
// server-side team data, never supplied by a browser.
function createMeetingService({store,loadOwnerIds,fetch:fetchImpl}) {
  return async function read(teamId,name) {
    if (typeof name !== 'string' || !name.trim() || name.length > 200) throw new Error('hubspot_invalid_name');
    const before=await store.status(teamId);
    if (!before || before.state !== 'active' || !before.generation) throw new Error('hubspot_reconnect');
    const ownerIds=await loadOwnerIds(teamId);
    if (!Array.isArray(ownerIds) || !ownerIds.length || ownerIds.some(id=>typeof id !== 'string' || !id)) throw new Error('hubspot_mapping_required');
    const token=await store.readAccess(teamId,before.generation);
    if (token.portalId !== before.portal_id) throw new Error('hubspot_connection_changed');
    const opts={fetch:fetchImpl,accessToken:token.accessToken};
    const contacts=await readAllPages({...opts,object:'contacts'});
    const allMeetings=await readAllPages({...opts,object:'meetings'});
    const allowed=new Set(ownerIds), meetings=allMeetings.filter(m=>allowed.has(m.properties?.hubspot_owner_id));
    if (meetings.length > 500) throw new Error('hubspot_evidence_too_large');
    const associations={};
    for (const meeting of meetings) associations[meeting.id]=await readMeetingContacts({...opts,meetingId:meeting.id});
    const [after,nowOwnerIds]=await Promise.all([store.status(teamId),loadOwnerIds(teamId)]);
    if (!after || after.state !== 'active' || after.generation !== before.generation || after.portal_id !== before.portal_id
        || !Array.isArray(nowOwnerIds) || [...new Set(ownerIds)].sort().join('\0') !== [...new Set(nowOwnerIds)].sort().join('\0')) throw new Error('hubspot_connection_changed');
    return { ...meetingEvidence({name,contacts,meetings,associations,authorizedOwnerIds:ownerIds}), observedAt:new Date().toISOString() };
  };
}
module.exports = {createMeetingService};
