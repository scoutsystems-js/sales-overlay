'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {matchCallMeeting}=require('../lib/hubspot-call-match');
const sample=()=>({callId:'call',appointments:[{matched_call_id:'call',external_attendee_email:'John@example.test',scheduled_start:'2026-12-20T12:00:00Z'}],contacts:[{id:'1',properties:{email:'john@example.test'}}],meetings:[{id:'2',properties:{hubspot_owner_id:'5',hs_meeting_start_time:'2026-12-20T12:00:00Z',hs_meeting_outcome:'NO_SHOW'}}],associations:{'2':['1']},authorizedOwnerIds:['5']});
test('matches only an already-linked appointment with exact contact, time and authorized owner',()=>{
  assert.deepEqual(matchCallMeeting(sample()),{state:'matched',source:'hubspot',meetingStatus:'no show',scheduledStart:'2026-12-20T12:00:00Z'});
  const wrong=sample();wrong.authorizedOwnerIds=['6'];assert.equal(matchCallMeeting(wrong).state,'unmatched');
  const missing=sample();missing.associations={};assert.equal(matchCallMeeting(missing).state,'unavailable');
});
test('duplicate contacts, appointments or meetings do not select a winner',()=>{
  const a=sample();a.contacts.push({id:'3',properties:{email:'JOHN@example.test'}});assert.equal(matchCallMeeting(a).state,'ambiguous');
  const b=sample();b.appointments.push({...b.appointments[0]});assert.equal(matchCallMeeting(b).state,'ambiguous');
  const c=sample();c.meetings.push({...c.meetings[0],id:'3'});c.associations['3']=['1'];assert.equal(matchCallMeeting(c).state,'ambiguous');
});
