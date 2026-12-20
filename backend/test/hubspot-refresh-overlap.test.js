'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHubSpotSyncService}=require('../lib/hubspot-sync-service');
const {createCloserReader}=require('../lib/hubspot-closer-reader');

// The in-memory claim is deliberately a stand-in for the Postgres RPC. These
// tests prove service behavior around a rejected claim, not database locking.
function fixture(shared) {
  let claimed=false, disconnected=false, refreshCalls=0, finishCalls=0;
  let startedResolve, releaseResolve;
  const started=new Promise(resolve=>{startedResolve=resolve;});
  const release=new Promise(resolve=>{releaseResolve=resolve;});
  const old={state:'active',generation:'old',portal_id:'123',expires_at:'2020-01-01T00:00:00Z'};
  let current={...old};
  const claim=async()=>{if(claimed) throw Error('busy');claimed=true;return {operation:'op',portalId:'123',hubUserId:'55',refreshToken:'fixture-refresh'};};
  const finish=async()=>{finishCalls++;if(disconnected)return false;current={...old,generation:'new',expires_at:'2035-01-01T00:00:00Z'};return true;};
  const store={status:async()=>disconnected?null:{...current},claimRefresh:claim,finishRefresh:finish,
    readAccess:async()=>{if(disconnected)throw Error('disconnected');return {portalId:'123',accessToken:'new'};},
    readCloserAccess:async()=>{if(disconnected)throw Error('disconnected');return {generation:current.generation,expiresAt:current.expires_at,portalId:'123',hubUserId:'55',ownerId:'5',accessToken:current.generation==='new'?'new':'old'};},
    claimCloserRefresh:claim,finishCloserRefresh:finish};
  const provider={refresh:async()=>{refreshCalls++;startedResolve();await release;return {portalId:'123',accessToken:'new',expiresIn:1800};},identity:async()=>({userId:'55'})};
  const access=shared?()=>createCloserReader({store,provider,validateActor:async()=>{}}).access('team','closer'):()=>createHubSpotSyncService({store,provider}).access('team');
  return {access,started,release:releaseResolve,disconnect:()=>{disconnected=true;},counts:()=>({refreshCalls,finishCalls})};
}
for(const shared of [false,true]) {
  const label=shared?'shared closer':'team';
  test(`${label}: a rejected competing claim never refreshes at the provider`,async()=>{
    const f=fixture(shared),first=f.access();await f.started;
    await assert.rejects(f.access(),/busy/);
    assert.deepEqual(f.counts(),{refreshCalls:1,finishCalls:0});
    f.release();await first;
    assert.deepEqual(f.counts(),{refreshCalls:1,finishCalls:1});
  });
  test(`${label}: disconnect during provider refresh prevents returning access`,async()=>{
    const f=fixture(shared),first=f.access();await f.started;
    f.disconnect();f.release();await assert.rejects(first);
    assert.deepEqual(f.counts(),{refreshCalls:1,finishCalls:1});
  });
}
