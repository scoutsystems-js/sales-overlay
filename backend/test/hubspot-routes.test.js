'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createHubSpotRouter } = require('../routes/hubspot');

async function fixture(t) {
  const profiles = { admin:{ user_id:'admin', role:'manager', active:true }, rep:{ user_id:'rep', role:'user', active:true }, inactive:{ user_id:'inactive', role:'manager', active:false } };
  const app = express();
  app.use('/hubspot', createHubSpotRouter({ authenticate:(req,res,next) => {
    const id = req.get('Authorization');
    if (!id) return res.status(401).end();
    req.user = { id }; next();
  }, profile: async id => { if (id === 'error') throw new Error('private database detail'); return profiles[id] || null; } }));
  const server = app.listen(0,'127.0.0.1');
  await new Promise(resolve => server.once('listening',resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port + '/hubspot';
}

test('status requires a current active team administrator and remains unavailable', async t => {
  const url = await fixture(t);
  assert.equal((await fetch(url+'/status')).status,401);
  for (const id of ['inactive','missing']) assert.equal((await fetch(url+'/status',{headers:{Authorization:id}})).status,403);
  assert.equal((await fetch(url+'/status',{headers:{Authorization:'rep'}})).status,403);
  const response = await fetch(url+'/status',{headers:{Authorization:'admin'}});
  assert.equal(response.status,403);
  assert.equal((await response.json()).code,'hubspot_forbidden');
  assert.equal((await fetch(url+'/status?team=other',{headers:{Authorization:'admin'}})).status,403);
  const error = await fetch(url+'/status',{headers:{Authorization:'error'}});
  assert.equal(error.status,503);
  assert.doesNotMatch(await error.text(),/private database detail/);
});

test('availability requires an active user and reflects the closed release gate', async t => {
  const url = await fixture(t);
  assert.equal((await fetch(url+'/availability')).status,401);
  assert.equal((await fetch(url+'/availability',{headers:{Authorization:'inactive'}})).status,403);
  for (const id of ['admin','rep']) {
    const response=await fetch(url+'/availability',{headers:{Authorization:id}});
    assert.equal(response.headers.get('cache-control'),'no-store');
    assert.deepEqual(await response.json(),{available:false});
  }
});

test('connect, callback, refresh and disconnect do not operate while lifecycle is incomplete', async t => {
  const url = await fixture(t);
  for (const [method, route] of [['POST','/connect'],['GET','/callback'],['POST','/refresh'],['DELETE','/connection']]) {
    const response = await fetch(url+route,{method, headers:{Authorization:'admin'}});
    assert.equal(response.status,route==='/callback'?503:403);
  }
});

test('pilot requires explicit team and user allowlist and denies everyone else at routes', async t => {
  const keys=['HUBSPOT_ENABLED','HUBSPOT_CLIENT_ID','HUBSPOT_CLIENT_SECRET','HUBSPOT_REDIRECT_URI','HUBSPOT_TOKEN_KEY','HUBSPOT_PILOT_TEAM_ID','HUBSPOT_PILOT_USER_IDS'];
  const previous=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
  t.after(()=>{for(const k of keys) previous[k]===undefined?delete process.env[k]:process.env[k]=previous[k];});
  const team='11111111-1111-4111-8111-111111111111', closer='22222222-2222-4222-8222-222222222222', other='33333333-3333-4333-8333-333333333333';
  Object.assign(process.env,{HUBSPOT_ENABLED:'true',HUBSPOT_CLIENT_ID:'fixture',HUBSPOT_CLIENT_SECRET:'fixture',HUBSPOT_REDIRECT_URI:'https://scout.example/hubspot/callback',HUBSPOT_TOKEN_KEY:Buffer.alloc(32,7).toString('base64'),HUBSPOT_PILOT_TEAM_ID:team,HUBSPOT_PILOT_USER_IDS:team+','+closer});
  const profiles={ [team]:{user_id:team,role:'manager',active:true}, [closer]:{user_id:closer,role:'user',active:true,managed_by:team}, [other]:{user_id:other,role:'user',active:true,managed_by:team} };
  const app=express();app.use('/hubspot',createHubSpotRouter({authenticate:(req,res,next)=>{req.user={id:req.get('Authorization')};next();},profile:async id=>profiles[id]||null,runtime:()=>({config:{},store:{status:async()=>null},provider:{}})}));
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
  const url='http://127.0.0.1:'+server.address().port+'/hubspot';
  const request=(path,id)=>fetch(url+path,{headers:{Authorization:id}});
  assert.equal((await (await request('/availability',team)).json()).available,true);
  assert.equal((await (await request('/availability',closer)).json()).available,false);
  assert.equal((await (await request('/availability',other)).json()).available,false);
  assert.equal((await request('/status',other)).status,403);
  profiles[closer].managed_by=other;
  assert.equal((await request('/status',closer)).status,403);
  process.env.HUBSPOT_PILOT_USER_IDS=team+',invalid';
  assert.equal((await (await request('/availability',team)).json()).available,false);
  assert.equal((await request('/status',team)).status,403);
  process.env.HUBSPOT_PILOT_USER_IDS=team+','+closer;
  process.env.HUBSPOT_ENABLED='false';
  assert.equal((await (await request('/availability',team)).json()).available,false);
  assert.equal((await fetch(url+'/callback')).status,503);
});
