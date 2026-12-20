'use strict';

// Pure evidence selection. The caller must only provide a complete snapshot of
// one portal and server-authorized owner mappings; names alone are not identity.
const OUTCOMES = Object.freeze({ SCHEDULED:'scheduled', COMPLETED:'completed', RESCHEDULED:'rescheduled', NO_SHOW:'no show', CANCELED:'canceled' });
const normalized = value => typeof value === 'string' ? value.trim().replace(/\s+/g,' ').toLocaleLowerCase('en-US') : '';
function meetingEvidence({ name, contacts, meetings, associations, authorizedOwnerIds }) {
  const wanted = normalized(name);
  if (!wanted || !Array.isArray(contacts) || !Array.isArray(meetings) || !associations || !Array.isArray(authorizedOwnerIds)
      || authorizedOwnerIds.length === 0 || authorizedOwnerIds.some(id => typeof id !== 'string' || !id)) throw new Error('hubspot_evidence_unavailable');
  const matching = contacts.filter(contact => normalized([contact?.properties?.firstname,contact?.properties?.lastname].filter(Boolean).join(' ')) === wanted);
  if (!matching.length) return { status:'not_found', meetings:[] };
  if (matching.length !== 1 || typeof matching[0].id !== 'string' || !matching[0].id) return { status:'ambiguous_contact', meetings:[] };
  const contactId=matching[0].id, owners=new Set(authorizedOwnerIds), result=[];
  for (const meeting of meetings) {
    if (!meeting || typeof meeting.id !== 'string' || !meeting.id || !Object.prototype.hasOwnProperty.call(associations,meeting.id)
        || !Array.isArray(associations[meeting.id]) || associations[meeting.id].some(id => typeof id !== 'string' || !id)) throw new Error('hubspot_evidence_incomplete');
    if (!associations[meeting.id].includes(contactId)) continue;
    const p=meeting.properties || {};
    if (typeof p.hubspot_owner_id !== 'string' || !owners.has(p.hubspot_owner_id)) continue;
    const outcome=typeof p.hs_meeting_outcome === 'string' ? OUTCOMES[p.hs_meeting_outcome.toUpperCase()] || 'unknown' : 'unknown';
    result.push({meetingId:meeting.id,scheduledStart:typeof p.hs_meeting_start_time === 'string' ? p.hs_meeting_start_time : null,
      meetingStatus:outcome,source:'hubspot',ownerId:p.hubspot_owner_id});
  }
  return { status:'matched', meetings:result };
}
module.exports = { meetingEvidence };
