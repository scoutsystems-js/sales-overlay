'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createCloserReader}=require('../lib/hubspot-closer-reader');

test('shared closer reads only with their own token and filters another owner',async()=>{
  let requests=0;
  const store={readCloserAccess:async(team,user)=>{assert.equal(team,'team');assert.equal(user,'closer');return {ownerId:'5',generation:'one',accessToken:'personal'};}};
  const fetch=async(url,options)=>{
    requests++;assert.equal(options.headers.Authorization,'Bearer personal');
    assert.equal(options.method,'GET');assert.doesNotMatch(url,/batch/);
    const results=url.includes('/contacts?')?[{id:'7',properties:{firstname:'Jane'}}]:[{id:'42',properties:{hubspot_owner_id:'5'}},{id:'43',properties:{hubspot_owner_id:'6'}}];
    return {ok:true,json:async()=>url.includes('/meetings/42?')?{id:'42',associations:{contacts:{results:[{id:'7'}]}}}:{results}};
  };
  const result=await createCloserReader({store,fetch}).read('team','closer');
  assert.deepEqual(result.owners,['5']);assert.deepEqual(result.data.meetings.map(x=>x.id),['42']);assert.equal(requests,3);
});
test('expired personal token refreshes only for the same HubSpot user and portal',async()=>{
  let refreshed=false;
  const store={readCloserAccess:async()=>({ownerId:'5',portalId:'123',hubUserId:'55',generation:refreshed?'new':'old',expiresAt:refreshed?'2035-01-01T00:00:00Z':'2020-01-01T00:00:00Z',accessToken:refreshed?'new-access':'old-access'}),claimCloserRefresh:async()=>({operation:'op',portalId:'123',hubUserId:'55',refreshToken:'secret'}),finishCloserRefresh:async(_t,_u,_g,_c,tokens)=>{assert.equal(tokens.refreshToken,'secret');refreshed=true;return true;}};
  const provider={refresh:async()=>({portalId:'123',accessToken:'new-access',expiresIn:1800}),identity:async()=>({userId:'55'})};
  const reader=createCloserReader({store,provider});
  assert.equal((await reader.access('team','closer')).accessToken,'new-access');
  refreshed=false;provider.identity=async()=>({userId:'99'});
  await assert.rejects(reader.access('team','closer'),/reconnect/);assert.equal(refreshed,false);
});
test('failed refresh, conflicting claim, or a disconnected binding returns no access',async()=>{
  const store={readCloserAccess:async()=>({ownerId:'5',generation:'old',expiresAt:'2020-01-01T00:00:00Z'}),claimCloserRefresh:async()=>({operation:'op',portalId:'123',hubUserId:'55',refreshToken:'secret'}),finishCloserRefresh:async()=>false};
  const provider={refresh:async()=>({portalId:'123',accessToken:'new',expiresIn:1800}),identity:async()=>({userId:'55'})};
  const reader=createCloserReader({store,provider});
  await assert.rejects(reader.access('team','closer'),/reconnect/);
  provider.refresh=async()=>{throw Error('revoked');};await assert.rejects(reader.access('team','closer'),/revoked/);
  store.claimCloserRefresh=async()=>{throw Error('busy');};await assert.rejects(reader.access('team','closer'),/busy/);
});
test('provider denial or a replaced login prevents any result',async()=>{
  let calls=0;
  const store={readCloserAccess:async()=>({ownerId:'5',generation:++calls===1?'old':'new',accessToken:'personal'})};
  const ok=async()=>({ok:true,json:async()=>({results:[]})});
  await assert.rejects(createCloserReader({store,fetch:ok}).read('team','closer'),/connection_changed/);
  await assert.rejects(createCloserReader({store,fetch:async()=>({ok:false,status:403})}).read('team','closer'),/access_denied/);
});
