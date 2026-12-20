'use strict';

// A calendar appointment must already have been matched to the Scout call by
// the existing reconciliation process. A name or time alone is not identity.
function matchCallMeeting({callId,appointments,contacts,meetings,associations,authorizedOwnerIds}) {
  if (typeof callId !== 'string' || !callId || !Array.isArray(appointments) || !Array.isArray(contacts)
      || !Array.isArray(meetings) || !associations || !Array.isArray(authorizedOwnerIds) || !authorizedOwnerIds.length)
    return {state:'unavailable'};
  const appointmentsForCall=appointments.filter(a=>a?.matched_call_id===callId);
  if (appointmentsForCall.length !== 1) return {state:appointmentsForCall.length?'ambiguous':'unmatched'};
  const appointment=appointmentsForCall[0], email=typeof appointment.external_attendee_email==='string' ? appointment.external_attendee_email.trim().toLowerCase() : '';
  const at=Date.parse(appointment.scheduled_start);
  if (!email || !Number.isFinite(at)) return {state:'unmatched'};
  const people=contacts.filter(c=>typeof c?.properties?.email==='string' && c.properties.email.trim().toLowerCase()===email);
  if (people.length !== 1 || typeof people[0].id !== 'string' || !people[0].id) return {state:people.length?'ambiguous':'unmatched'};
  const owners=new Set(authorizedOwnerIds), candidates=[];
  for (const meeting of meetings) {
    const p=meeting?.properties || {};
    if (!owners.has(p.hubspot_owner_id)) continue;
    if (Date.parse(p.hs_meeting_start_time)!==at) continue;
    if (!meeting.id || !Object.prototype.hasOwnProperty.call(associations,meeting.id) || !Array.isArray(associations[meeting.id])) return {state:'unavailable'};
    if (associations[meeting.id].includes(people[0].id)) candidates.push(meeting);
  }
  if (candidates.length !== 1) return {state:candidates.length?'ambiguous':'unmatched'};
  const values={SCHEDULED:'scheduled',COMPLETED:'completed',RESCHEDULED:'rescheduled',NO_SHOW:'no show',CANCELED:'canceled'};
  const raw=candidates[0].properties.hs_meeting_outcome;
  return {state:'matched',source:'hubspot',meetingStatus:typeof raw==='string' ? values[raw.toUpperCase()] || 'unknown' : 'unknown',scheduledStart:appointment.scheduled_start};
}
module.exports = {matchCallMeeting};
