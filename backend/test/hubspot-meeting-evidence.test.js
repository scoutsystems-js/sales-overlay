'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {meetingEvidence}=require('../lib/hubspot-meeting-evidence');
const {readMeetingContacts,readOwners}=require('../lib/hubspot-readonly-client');
const {createMeetingService}=require('../lib/hubspot-meeting-service');
const john={id:'contact-1',properties:{firstname:'John',lastname:'Smith'}};
const meeting=(id,owner,outcome)=>({id,properties:{hubspot_owner_id:owner,hs_meeting_outcome:outcome,hs_meeting_start_time:'2026-12-20T12:00:00Z'}});
test('returns only associated meetings owned by an explicitly authorized owner and labels CRM status',()=>{
  const result=meetingEvidence({name:'John Smith',contacts:[john],meetings:[meeting('m1','owner-1','NO_SHOW'),meeting('m2','owner-2','RESCHEDULED')],associations:{m1:['contact-1'],m2:['contact-1']},authorizedOwnerIds:['owner-1']});
  assert.equal(result.status,'matched');assert.deepEqual(result.meetings.map(x=>[x.meetingId,x.meetingStatus,x.source]),[['m1','no show','hubspot']]);
});
test('duplicate names require disambiguation; missing status stays unknown',()=>{
  const duplicate=meetingEvidence({name:'John Smith',contacts:[john,{...john,id:'contact-2'}],meetings:[],associations:{},authorizedOwnerIds:['owner-1']});
  assert.equal(duplicate.status,'ambiguous_contact');
  const result=meetingEvidence({name:'John Smith',contacts:[john],meetings:[meeting('m1','owner-1',null)],associations:{m1:['contact-1']},authorizedOwnerIds:['owner-1']});
  assert.equal(result.meetings[0].meetingStatus,'unknown');
});
test('missing mappings or incomplete associations fail closed',()=>{
  assert.throws(()=>meetingEvidence({name:'John Smith',contacts:[john],meetings:[],associations:{},authorizedOwnerIds:[]}),/unavailable/);
  assert.throws(()=>meetingEvidence({name:'John Smith',contacts:[john],meetings:[meeting('m1','owner-1','NO_SHOW')],associations:{},authorizedOwnerIds:['owner-1']}),/incomplete/);
});
test('meeting contact lookup uses only read-only documented detail requests and rejects partial associations',async()=>{
  let request;
  const fetch=async(url,options)=>{request={url,options};return {ok:true,json:async()=>({id:'42',associations:{contacts:{results:[{id:'7'}]}}})};};
  assert.deepEqual(await readMeetingContacts({fetch,accessToken:'fixture',meetingId:'42'}),['7']);
  assert.equal(request.options.method,'GET');assert.equal(new URL(request.url).origin,'https://api.hubapi.com');
  assert.equal(new URL(request.url).pathname,'/crm/objects/2026-09/meetings/42');
  assert.equal(new URL(request.url).searchParams.get('associations'),'contacts');
  const partial=async()=>({ok:true,json:async()=>({id:'42',associations:{contacts:{results:[],paging:{next:{after:'more'}}}}})});
  await assert.rejects(readMeetingContacts({fetch:partial,accessToken:'fixture',meetingId:'42'}),/incomplete/);
  await assert.rejects(readMeetingContacts({fetch,accessToken:'fixture',meetingId:'../other'}),/unavailable/);
});
test('on-demand evidence rechecks the team connection and mapping before returning results',async()=>{
  let generation='one';
  const store={status:async()=>({state:'active',generation,portal_id:'1'}),readAccess:async()=>({portalId:'1',accessToken:'fixture'})};
  const fetch=async url=>({ok:true,json:async()=>url.includes('/contacts?') ? {results:[{id:'7',properties:{firstname:'John',lastname:'Smith'}}]} : url.includes('/meetings?') ? {results:[{id:'42',properties:{hubspot_owner_id:'5',hs_meeting_outcome:'RESCHEDULED'}}]} : {id:'42',associations:{contacts:{results:[{id:'7'}]}}}});
  const service=createMeetingService({store,loadOwnerIds:async()=>['5'],fetch});
  const result=await service('team','John Smith');
  assert.equal(result.meetings[0].meetingStatus,'rescheduled');
  let checks=0;
  const changed=createMeetingService({store,loadOwnerIds:async()=>{checks++;return checks===1?['5']:['6'];},fetch});
  await assert.rejects(changed('team','John Smith'),/connection_changed/);
});
test('owner list is read-only, requires explicit active status, and refuses incomplete pagination',async()=>{
  let requested;
  const fetch=async(url,options)=>{requested={url,options};return {ok:true,json:async()=>({results:[{id:'5',firstName:'A',lastName:'B',archived:false},{id:'6',archived:true}]})};};
  assert.deepEqual(await readOwners({fetch,accessToken:'fixture'}),[{id:'5',name:'A B',userId:null}]);
  assert.equal(requested.options.method,'GET');
  assert.equal(new URL(requested.url).pathname,'/crm/owners/2026-09');
  await assert.rejects(readOwners({accessToken:'fixture',fetch:async()=>({ok:true,json:async()=>({results:[{id:'5'}]})})}),/invalid_response/);
});
test('closer owner identification uses only the supported paginated owner list with their own token',async()=>{
  const paths=[];
  const fetch=async(url,options)=>{const parsed=new URL(url);paths.push(parsed.pathname);assert.equal(options.method,'GET');assert.equal(options.headers.Authorization,'Bearer closer-token');return {ok:true,json:async()=>parsed.searchParams.has('after')?{results:[{id:'5',userId:55,archived:false}]}:{results:[],paging:{next:{after:'next'}}}};};
  const owners=await readOwners({fetch,accessToken:'closer-token'});
  assert.deepEqual(paths,['/crm/owners/2026-09','/crm/owners/2026-09']);
  assert.equal(owners[0].userId,'55');
});
