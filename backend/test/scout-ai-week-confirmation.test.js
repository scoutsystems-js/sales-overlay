'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createWeekConfirmations, CONFIRM_TEXT, TTL_MS} = require('../lib/scout-ai-week-confirmation');

function fixture() {
  let now = Date.parse('2026-07-08T14:30:00Z');
  let members = ['manager','rep'];
  let allowed = true;
  let reads = 0;
  let onRead = async () => {};
  const service = createWeekConfirmations({ clock:()=>now, authorize:async()=>allowed,
    resolveTeam:async(_db,req)=>({mode:'own',keyId:req.user.id,memberIds:members.slice(),label:'Test team'}),
    aggregateWindow:async(_db,ids,from,to)=>{reads++; await onRead(); return {rep:Object.fromEntries(ids.map((id,i)=>[id,{calls_analyzed:i ? 2 : 3,close_won:i ? 1 : 0}]))};} });
  const actor = {id:'manager',role:'manager'};
  const profiles = [{user_id:'manager',name:'Manager'}, {user_id:'rep',name:'Rep'}];
  const propose = async () => service.propose({},actor,profiles,service.start(actor));
  return {service, actor, propose, reads:()=>reads, setMembers:x=>{members=x;}, setAllowed:x=>{allowed=x;}, advance:x=>{now+=x;}, setOnRead:x=>{onRead=x;}};
}

test('proposal states exact scope and does not read counts; one confirmation returns labeled partial result', async () => {
  const f=fixture(), p=await f.propose();
  assert.equal(f.reads(),0); assert.match(p.answer,/Test team \(Manager, Rep\)/);
  assert.match(p.answer,/2026-07-06 00:00:00 through 2026-07-08 09:30:00 EST/);
  assert.match(p.answer,/No other filters or periods/); assert.match(p.answer,/not all calls or verified sales/);
  const result=await f.service.confirm({},f.actor,CONFIRM_TEXT,p.follow_up_context);
  assert.equal(f.reads(),1); assert.match(result.answer,/graded 5 team calls; 1 was recorded as closed/);
  assert.match(result.answer,/ungraded calls and missing recordings may be absent/);
  await assert.rejects(f.service.confirm({},f.actor,CONFIRM_TEXT,p.follow_up_context));
});

test('edited, cross-actor, expired and superseded confirmations never read counts', async () => {
  for (const type of ['question','context','actor','role','expired','superseded']) {
    const f=fixture(), p=await f.propose();
    if(type==='expired') f.advance(TTL_MS+1);
    if(type==='superseded') f.service.start(f.actor);
    const actor=type==='actor'?{id:'other',role:'manager'}:type==='role'?{id:'manager',role:'owner'}:f.actor;
    const context=type==='context'?{...p.follow_up_context,filter:'morning'}:p.follow_up_context;
    await assert.rejects(f.service.confirm({},actor,type==='question'?'yes':CONFIRM_TEXT,context),type);
    assert.equal(f.reads(),0,type);
  }
});

test('changed team or authorization rejects before returning a result', async () => {
  const f=fixture(), p=await f.propose(); f.setMembers(['manager','other']);
  await assert.rejects(f.service.confirm({},f.actor,CONFIRM_TEXT,p.follow_up_context)); assert.equal(f.reads(),0);
  const g=fixture(), q=await g.propose(); g.setOnRead(async()=>g.setMembers(['manager','other']));
  await assert.rejects(g.service.confirm({},g.actor,CONFIRM_TEXT,q.follow_up_context));
  const h=fixture(), v=await h.propose(); h.setAllowed(false);
  await assert.rejects(h.service.confirm({},h.actor,CONFIRM_TEXT,v.follow_up_context)); assert.equal(h.reads(),0);
});

test('new message during an in-flight count invalidates the result', async () => {
  const f=fixture(), p=await f.propose(); f.setOnRead(async()=>f.service.start(f.actor));
  await assert.rejects(f.service.confirm({},f.actor,CONFIRM_TEXT,p.follow_up_context));
});

test('the saved cutoff is exactly the second shown for confirmation', async () => {
  const f=fixture(); f.advance(789); const p=await f.propose();
  const result=await f.service.confirm({},f.actor,CONFIRM_TEXT,p.follow_up_context);
  assert.equal(result.evidence.window.to,'2026-07-08T14:30:00.000Z');
});
