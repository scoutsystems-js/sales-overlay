'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const authPath = require.resolve('../middleware/auth');
const auth = require(authPath);
require.cache[authPath].exports = Object.assign({}, auth, { requireAuth(req, _res, next) { req.user={id:req.headers['x-actor'],role:'manager'}; req.userProfileRole='manager'; next(); } });
const usagePath = require.resolve('../lib/model-usage');
require(usagePath);
require.cache[usagePath].exports = { usageFor: () => async () => ({content:[{type:'tool_use',id:'fixture',name:'propose_team_week_totals',input:{scope:'own_team',period:'this_week',extra_filters:[]}}]}) };
const route = require('../routes/scout-ai');

function database() {
  const now = require('../lib/scout-ai-team-week').estWeek(new Date()).from;
  const profiles=[{user_id:'manager',role:'manager',active:true,managed_by:null,first_name:'Manager',last_name:'One',team_name:'Fixture'}, {user_id:'rep',role:'user',active:true,managed_by:'manager',first_name:'Rep',last_name:'One'}, {user_id:'other',role:'user',active:true,managed_by:'other-manager',first_name:'Other',last_name:'Rep'}];
  const data={user_profiles:profiles,manager_rep_assignments:[],fathom_calls:[{id:'call1',user_id:'manager',fathom_call_id:'real-1',call_date:now,not_a_sales_call:false,duplicate_of:null},{id:'call2',user_id:'rep',fathom_call_id:'real-2',call_date:now,not_a_sales_call:false,duplicate_of:null},{id:'outside',user_id:'other',fathom_call_id:'real-3',call_date:now,not_a_sales_call:false,duplicate_of:null}],call_analyses:[{fathom_call_id:'call1',status:'done',outcome:'closed'},{fathom_call_id:'call2',status:'done',outcome:'follow_up'},{fathom_call_id:'outside',status:'done',outcome:'closed'}],call_highlights:[]};
  let callReads=0;
  return {getReads:()=>callReads,auth:{admin:{listUsers:async()=>({data:{users:profiles.map(p=>({id:p.user_id,email:p.user_id+'@example.invalid'}))},error:null})}},from(table){
    const filters=[];let lo=0,hi=999;
    const rows=()=> (data[table] || []).filter(row=>filters.every(fn=>fn(row))).slice(lo,hi+1);
    const q={select(){return q;},order(){return q;},eq(k,v){filters.push(row=>row[k]===v);return q;},in(k,v){filters.push(row=>v.includes(row[k]));return q;},gte(k,v){filters.push(row=>Date.parse(row[k])>=Date.parse(v));return q;},lte(k,v){filters.push(row=>Date.parse(row[k])<=Date.parse(v));return q;},not(k,_op,v){filters.push(row=>row[k]!==v);return q;},is(k,v){filters.push(row=>row[k]===v);return q;},range(a,b){lo=a;hi=b;return q;},maybeSingle(){return Promise.resolve({data:rows()[0]||null,error:null});},then(resolve,reject){if(table==='fathom_calls')callReads++;return Promise.resolve({data:rows(),error:null}).then(resolve,reject);}};return q;
  }};
}

test('synthetic HTTP proposal and confirmation count only the signed-in manager team once', async () => {
  const db=database(); route._setAdminClientForTests(db);
  const app=express(); app.use(express.json()); app.use('/scout-ai',route);
  const server=await new Promise(resolve=>{const s=app.listen(0,()=>resolve(s));});
  async function ask(actor,body) { return new Promise((resolve,reject)=>{const payload=JSON.stringify(body);const req=http.request({port:server.address().port,path:'/scout-ai/ask',method:'POST',headers:{'content-type':'application/json','content-length':Buffer.byteLength(payload),'x-actor':actor}},res=>{let text='';res.on('data',x=>text+=x);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(text)}));});req.on('error',reject);req.end(payload);}); }
  try {
    const first=await ask('manager',{question:'how are calls and closes looking this week?'});
    assert.equal(first.status,200); assert.equal(first.body.status,'confirm_team_week'); assert.equal(db.getReads(),0);
    assert.match(first.body.answer,/No other filters or periods/);
    const body={question:'Confirm weekly team totals',follow_up_context:first.body.follow_up_context};
    const wrong=await ask('other',body); assert.equal(wrong.body.status,'unsupported'); assert.equal(db.getReads(),0);
    const result=await ask('manager',body); assert.equal(result.body.status,'answered'); assert.match(result.body.answer,/graded 2 team calls; 1 was recorded as closed/);
    const replay=await ask('manager',body); assert.equal(replay.body.status,'unsupported'); assert.equal(db.getReads(),1);
  } finally { await new Promise(resolve=>server.close(resolve)); route._setAdminClientForTests(null); }
});
