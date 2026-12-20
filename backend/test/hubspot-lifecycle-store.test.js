'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHubSpotLifecycleStore } = require('../lib/hubspot-lifecycle-store');
const team = '11111111-1111-4111-8111-111111111111';
const actor = '22222222-2222-4222-8222-222222222222';
const generation = '33333333-3333-4333-8333-333333333333';
const key = Buffer.alloc(32, 7).toString('base64');

test('begin hashes independent state and browser secrets and scopes the request to team and actor', async () => {
  let request;
  const store = createHubSpotLifecycleStore({ rpc:async (name, args) => { request = { name, args }; return { data:null }; } }, key);
  const result = await store.begin(team, actor);
  assert.notEqual(result.state, result.browser);
  assert.equal(request.name, 'hubspot_begin');
  assert.equal(request.args.p_team, team);
  assert.equal(request.args.p_actor, actor);
  assert.match(request.args.p_state_hash, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(request).includes(result.state));
  assert.ok(!JSON.stringify(request).includes(result.browser));
});

test('binding and refresh never send plaintext tokens to storage and errors hide provider or database details', async () => {
  const calls = [];
  const store = createHubSpotLifecycleStore({ rpc:async (name, args) => { calls.push({name,args}); return { data:true }; } }, key);
  const tokens = { portalId:'123', accessToken:'fixture-access', refreshToken:'fixture-refresh', expiresAt:'2035-01-01T00:00:00Z' };
  assert.equal(await store.bind(team, actor, 'a'.repeat(43), 'b'.repeat(43), tokens), true);
  assert.equal(await store.finishRefresh(team, generation, actor, tokens), true);
  assert.equal(await store.bindCloser(team,actor,'a'.repeat(43),'b'.repeat(43),'123','5','55','fixture-personal','fixture-personal-refresh','2035-01-01T00:00:00Z'),true);
  assert.ok(!JSON.stringify(calls).includes('fixture-access'));
  assert.ok(!JSON.stringify(calls).includes('fixture-refresh'));
  assert.ok(!JSON.stringify(calls).includes('fixture-personal'));
  assert.equal(calls[2].args.p_user,actor);
  const failed = createHubSpotLifecycleStore({ rpc:async () => ({ error:{ message:'private provider payload' } }) }, key);
  await assert.rejects(failed.disconnect(team, generation), { message:'hubspot_storage_failed' });
  await assert.rejects(store.disconnect('wrong-team', generation), { message:'hubspot_invalid_context' });
});

test('SQL declares server-only access and scoped compare-and-swap operations', () => {
  const sql = fs.readFileSync(path.join(__dirname,'../migrations/20261220021310_hubspot_lifecycle_storage.sql'), 'utf8');
  assert.match(sql, /enable row level security/g);
  assert.match(sql, /revoke all on public\.hubspot_team_connections, public\.hubspot_oauth_states from public, anon, authenticated/i);
  assert.match(sql, /s\.consumed_at is null and s\.expires_at > clock_timestamp\(\)/i);
  assert.match(sql, /portal_id text unique/i);
  assert.match(sql, /c\.team_id = p_team and c\.generation = p_generation and c\.refresh_operation = p_operation/i);
});
