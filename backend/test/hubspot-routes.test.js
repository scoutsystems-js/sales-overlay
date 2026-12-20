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
  assert.equal((await fetch(url+'/status',{headers:{Authorization:'rep'}})).status,503);
  const response = await fetch(url+'/status',{headers:{Authorization:'admin'}});
  assert.equal(response.status,503);
  assert.equal((await response.json()).code,'hubspot_unavailable');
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
    assert.equal(response.status,503);
  }
});
