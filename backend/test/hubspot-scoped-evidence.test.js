'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readScopedEvidence}=require('../lib/hubspot-scoped-evidence');
const {meetingEvidence}=require('../lib/hubspot-meeting-evidence');
const fs=require('node:fs'),path=require('node:path');
const response=data=>({ok:true,json:async()=>data});
test('requests only authorized meetings and their associated contacts, preserving ambiguity',async()=>{
  const calls=[];
  const fetch=async(url,opt)=>{calls.push({url,opt});const path=new URL(url).pathname;
    if(path.endsWith('/meetings/search')){assert.equal(JSON.parse(opt.body).filterGroups[0].filters[0].value,'5');return response({total:1,results:[{id:'42',properties:{hubspot_owner_id:'5'}}]});}
    if(path.endsWith('/associations/contacts'))return response({results:[{toObjectId:'7'},{toObjectId:'8'}]});
    assert.ok(path.endsWith('/contacts/batch/read'));assert.deepEqual(JSON.parse(opt.body).inputs.map(x=>x.id),['7','8']);return response({status:'COMPLETE',results:[{id:'7',properties:{firstname:'John',lastname:'Smith',email:'one@example.test'}},{id:'8',properties:{firstname:'John',lastname:'Smith',email:'two@example.test'}}]});};
  const data=await readScopedEvidence({fetch,accessToken:'fixture',ownerIds:['5']});
  assert.equal(meetingEvidence({...data,name:'John Smith',authorizedOwnerIds:['5']}).status,'ambiguous_contact');
  assert.equal(calls.length,3);assert.ok(calls.every(c=>new URL(c.url).pathname!=='/crm/objects/2026-09/contacts'));
});
test('empty meetings never trigger a contact request',async()=>{
  let calls=0;const data=await readScopedEvidence({accessToken:'fixture',ownerIds:['5'],fetch:async()=>{calls++;return response({total:0,results:[]});}});
  assert.deepEqual(data,{meetings:[],contacts:[],associations:{},coverage:'indexed_may_lag'});assert.equal(calls,1);
});
test('pagination completes associations, but missing batches, cursors or unauthorized owners fail closed',async()=>{
  let page=0;const fetch=async(url)=>{const path=new URL(url).pathname;
    if(path.endsWith('/meetings/search'))return response({total:1,results:[{id:'42',properties:{hubspot_owner_id:'5'}}]});
    if(path.endsWith('/associations/contacts'))return response(++page===1?{results:[{toObjectId:'7'}],paging:{next:{after:'next'}}}:{results:[{toObjectId:'8'}]});
    return response({status:'COMPLETE',results:[{id:'7',properties:{}}]});};
  await assert.rejects(readScopedEvidence({fetch,accessToken:'fixture',ownerIds:['5']}),/incomplete/);
  await assert.rejects(readScopedEvidence({accessToken:'fixture',ownerIds:['5'],fetch:async()=>response({total:1,results:[{id:'42',properties:{hubspot_owner_id:'6'}}]})}),/incomplete/);
  await assert.rejects(readScopedEvidence({accessToken:'fixture',ownerIds:['5'],fetch:async()=>response({total:2,results:[{id:'42',properties:{hubspot_owner_id:'5'}}],paging:{next:{}}})}),/pagination/);
});
test('pages meetings and associations fully and includes an attendee owned by someone else',async()=>{
  const calls=[];const fetch=async(url,opt)=>{calls.push(url);const u=new URL(url),body=opt.body?JSON.parse(opt.body):null;
    if(u.pathname.endsWith('/meetings/search'))return response(body.after?{total:2,results:[{id:'43',properties:{hubspot_owner_id:'5'}}]}:{total:2,results:[{id:'42',properties:{hubspot_owner_id:'5'}}],paging:{next:{after:'1'}}});
    if(u.pathname.includes('/42/associations/'))return response(u.searchParams.has('after')?{results:[{toObjectId:'8'}]}:{results:[{toObjectId:'7'}],paging:{next:{after:'cursor'}}});
    if(u.pathname.includes('/43/associations/'))return response({results:[]});
    return response({status:'COMPLETE',results:[{id:'7',properties:{firstname:'Jane',lastname:'Doe',email:'jane@example.test',hubspot_owner_id:'6'}},{id:'8',properties:{firstname:'John',lastname:'Smith',email:'john@example.test',hubspot_owner_id:'6'}}]});};
  const data=await readScopedEvidence({fetch,accessToken:'fixture',ownerIds:['5']});
  assert.deepEqual(data.associations['42'],['7','8']);assert.deepEqual(data.associations['43'],[]);
  assert.equal(data.contacts.length,2);assert.equal(data.contacts[1].properties.hubspot_owner_id,undefined);assert.equal(calls.length,6);
});
test('authorization change prevents the next request and no partial result is returned',async()=>{
  let requests=0,checks=0;const fetch=async()=>{requests++;return response({total:1,results:[{id:'42',properties:{hubspot_owner_id:'5'}}]});};
  await assert.rejects(readScopedEvidence({fetch,accessToken:'fixture',ownerIds:['5'],beforeRequest:async()=>{if(++checks>1)throw Error('hubspot_connection_changed');}}),/connection_changed/);
  assert.equal(requests,1);
});
test('an unexpected unrelated contact in the batch response fails closed',async()=>{
  const fetch=async url=>{const path=new URL(url).pathname;
    if(path.endsWith('/meetings/search'))return response({total:1,results:[{id:'42',properties:{hubspot_owner_id:'5'}}]});
    if(path.endsWith('/associations/contacts'))return response({results:[{toObjectId:'7'}]});
    return response({status:'COMPLETE',results:[{id:'99',properties:{firstname:'John',lastname:'Smith'}}]});};
  await assert.rejects(readScopedEvidence({fetch,accessToken:'fixture',ownerIds:['5']}),/incomplete/);
});
test('mapping migration invalidates old snapshots and rotates generation on each change',()=>{
  const sql=fs.readFileSync(path.join(__dirname,'../migrations/20261220051036_hubspot_owner_snapshot_invalidation.sql'),'utf8');
  assert.match(sql,/update public\.hubspot_sync_snapshots set state='failed',completed_at=null/);
  assert.match(sql,/update public\.hubspot_team_connections set generation=gen_random_uuid\(\)/);
  assert.match(sql,/after insert or update or delete on public\.hubspot_team_owners/i);
});
test('101 associated contacts are retrieved in two bounded batches',async()=>{
  const batches=[];const fetch=async(url,opt)=>{const path=new URL(url).pathname;
    if(path.endsWith('/meetings/search'))return response({total:1,results:[{id:'42',properties:{hubspot_owner_id:'5'}}]});
    if(path.endsWith('/associations/contacts'))return response({results:Array.from({length:101},(_,i)=>({toObjectId:String(i+1)}))});
    const ids=JSON.parse(opt.body).inputs.map(x=>x.id);batches.push(ids.length);
    return response({status:'COMPLETE',results:ids.map(id=>({id,properties:{firstname:'Name',lastname:id,email:id+'@example.test'}}))});};
  const data=await readScopedEvidence({fetch,accessToken:'fixture',ownerIds:['5']});assert.equal(data.contacts.length,101);assert.deepEqual(batches,[100,1]);
});
test('missing associated identity, partial batch, rate limit and cap fail closed',async()=>{
  for(const bad of [{id:'7',properties:{firstname:'John',lastname:'Smith'}},{id:'7',properties:{firstname:null,lastname:'Smith',email:'x@example.test'}}]) {
    const fetch=async url=>{const path=new URL(url).pathname;if(path.endsWith('/meetings/search'))return response({total:1,results:[{id:'42',properties:{hubspot_owner_id:'5'}}]});if(path.endsWith('/associations/contacts'))return response({results:[{toObjectId:'7'}]});return response({status:'COMPLETE',results:[bad]});};
    await assert.rejects(readScopedEvidence({fetch,accessToken:'fixture',ownerIds:['5']}),/incomplete/);
  }
  await assert.rejects(readScopedEvidence({accessToken:'fixture',ownerIds:['5'],fetch:async()=>({ok:false,status:429})}),/rate_limited/);
  await assert.rejects(readScopedEvidence({accessToken:'fixture',ownerIds:['5'],fetch:async()=>response({total:501,results:[]})}),/too_large/);
});
