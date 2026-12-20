'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readAllPages, readPilotSnapshot } = require('../lib/hubspot-readonly-client');

function response(status, body) { return { ok: status >= 200 && status < 300, status, json: async () => body, headers: { get: () => null } }; }

test('reads every page using only the fixed HubSpot host and GET', async () => {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ url: new URL(url), options });
    return response(200, calls.length === 1 ? { results: [{ id: '1' }], paging: { next: { after: 'next', link: 'https://evil.example' } } } : { results: [{ id: '2' }] });
  };
  const rows = await readAllPages({ fetch, accessToken: 'fixture', object: 'contacts' });
  assert.deepEqual(rows.map(r => r.id), ['1', '2']);
  assert.ok(calls.every(c => c.url.origin === 'https://api.hubapi.com' && c.options.method === 'GET'));
  assert.equal(calls[1].url.searchParams.get('after'), 'next');
});

test('a failed or looping page never returns a partial snapshot', async () => {
  let count = 0;
  await assert.rejects(readAllPages({ accessToken: 'fixture', object: 'meetings', fetch: async () => {
    count++; return count === 1 ? response(200, { results: [{ id: '1' }], paging: { next: { after: 'x' } } }) : response(403, {});
  } }), /hubspot_access_denied/);
  await assert.rejects(readAllPages({ accessToken: 'fixture', object: 'contacts', fetch: async () => response(200, { results: [], paging: { next: { after: 'same' } } }) }), /hubspot_pagination_incomplete/);
});

test('pilot snapshot refuses partial data and never exposes provider error bodies', async () => {
  await assert.rejects(readPilotSnapshot({ accessToken: 'fixture', fetch: async url => {
    if (url.includes('/deals')) return response(401, { message: 'sensitive provider detail' });
    return response(200, { results: [] });
  } }), error => error.message === 'hubspot_reconnect' && !error.message.includes('sensitive'));
});

test('rejects unknown objects, malformed pages and excessive retries', async () => {
  await assert.rejects(readAllPages({ accessToken: 'fixture', object: 'emails', fetch: async () => response(200,{results:[]}) }), /hubspot_unsupported_object/);
  await assert.rejects(readAllPages({ accessToken: 'fixture', object: 'contacts', fetch: async () => response(200,{}) }), /hubspot_invalid_response/);
  let attempts=0;
  await assert.rejects(readAllPages({ accessToken: 'fixture', object: 'contacts', fetch: async () => { attempts++; return response(429,{}); }, sleep: async () => {} }), /hubspot_temporarily_unavailable/);
  assert.equal(attempts, 3);
});

test('respects a bounded Retry-After and refuses an excessive wait', async () => {
  let count=0; const waits=[];
  await readAllPages({ accessToken:'fixture',object:'contacts',sleep:async ms=>waits.push(ms),fetch:async()=>{
    count++; return count===1 ? {ok:false,status:429,headers:{get:()=> '2'}} : response(200,{results:[]});
  }});
  assert.deepEqual(waits,[2000]);
  await assert.rejects(readAllPages({accessToken:'fixture',object:'contacts',sleep:async()=>assert.fail('must not sleep'),fetch:async()=>({ok:false,status:429,headers:{get:()=> '120'}})}),/hubspot_retry_later/);
});

test('only the requested safe properties survive the provider response', async () => {
  const rows=await readAllPages({accessToken:'fixture',object:'meetings',fetch:async()=>response(200,{results:[{id:'1',properties:{hs_meeting_outcome:'NO_SHOW',hs_meeting_body:'sensitive description',hubspot_owner_id:'22'}}]})});
  assert.deepEqual(rows,[{id:'1',properties:{hs_meeting_outcome:'NO_SHOW',hubspot_owner_id:'22'}}]);
});

test('missing meeting outcome remains unknown, regardless of deal stage', async () => {
  const snapshot=await readPilotSnapshot({accessToken:'fixture',fetch:async url=>{
    if(url.includes('/meetings')) return response(200,{results:[{id:'m',properties:{hubspot_owner_id:'22'}}]});
    if(url.includes('/deals')) return response(200,{results:[{id:'d',properties:{dealstage:'closedlost'}}]});
    return response(200,{results:[]});
  }});
  assert.equal(snapshot.meetings[0].properties.hs_meeting_outcome,undefined);
  assert.equal(snapshot.deals[0].properties.dealstage,'closedlost');
});
