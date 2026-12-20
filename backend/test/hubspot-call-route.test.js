'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const express=require('express');
const {createHubSpotRouter}=require('../routes/hubspot');
test('call status requires a manager and a call in their team and uses matched calendar evidence',async t=>{
  const callId='11111111-1111-4111-8111-111111111111';
  let owner='closer';
  const database={from:table=>({select(){return this;},eq(){return this;},limit:async()=>({data:[{matched_call_id:callId,external_attendee_email:'john@example.test',scheduled_start:'2026-12-20T12:00:00Z'}]}),maybeSingle:async()=>({data:table==='fathom_calls'?{id:callId,user_id:owner}:null})})};
  const snapshot={completedAt:'2026-12-20T13:00:00Z',owners:['5'],data:{contacts:[{id:'1',properties:{email:'john@example.test'}}],meetings:[{id:'2',properties:{hubspot_owner_id:'5',hs_meeting_start_time:'2026-12-20T12:00:00Z',hs_meeting_outcome:'RESCHEDULED'}}],associations:{'2':['1']}}};
  const app=express();app.use('/hubspot',createHubSpotRouter({pilotPolicy:()=>({}),pilotAllowed:()=>true,database:()=>database,authenticate:(req,res,next)=>{req.user={id:req.get('Authorization')};next();},profile:async id=>({user_id:id,role:id==='rep'?'user':'manager',active:true}),resolveTeam:async()=>({keyId:'manager',mode:'own',memberIds:['manager','closer']}),runtime:()=>({config:{},store:{},provider:{},syncService:{current:async()=>snapshot}})}));
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));t.after(()=>new Promise(r=>server.close(r)));
  const url='http://127.0.0.1:'+server.address().port+'/hubspot/call-status/'+callId;
  const request=id=>fetch(url,{headers:{Authorization:id}});
  const response=await request('manager');assert.equal(response.status,200);assert.equal((await response.json()).meetingStatus,'rescheduled');
  assert.equal((await request('rep')).status,404);
  owner='rep';assert.equal((await request('rep')).status,200);
  owner='other-team';assert.equal((await request('manager')).status,404);
});
