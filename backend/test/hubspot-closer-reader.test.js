'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createCloserReader}=require('../lib/hubspot-closer-reader');
const validateActor=async()=>{};

test('shared closer reads only with their own token and filters another owner',async()=>{
  let requests=0;
  const store={readCloserAccess:async(team,user)=>{assert.equal(team,'team');assert.equal(user,'closer');return {ownerId:'5',generation:'one',accessToken:'personal'};}};
  const fetch=require('./helpers/hubspot-scoped-fixture')({onRequest:(url,options)=>{
    requests++;assert.equal(options.headers.Authorization,'Bearer personal');
    assert.doesNotMatch(url,/associations.*batch/);
  }});
  const result=await createCloserReader({store,fetch,validateActor}).read('team','closer');
  assert.deepEqual(result.owners,['5']);assert.deepEqual(result.data.meetings.map(x=>x.id),['42']);assert.equal(requests,3);
});
test('expired personal token refreshes only for the same HubSpot user and portal',async()=>{
  let refreshed=false;
  const store={readCloserAccess:async()=>({ownerId:'5',portalId:'123',hubUserId:'55',generation:refreshed?'new':'old',expiresAt:refreshed?'2035-01-01T00:00:00Z':'2020-01-01T00:00:00Z',accessToken:refreshed?'new-access':'old-access'}),claimCloserRefresh:async()=>({operation:'op',portalId:'123',hubUserId:'55',refreshToken:'secret'}),finishCloserRefresh:async(_t,_u,_g,_c,tokens)=>{assert.equal(tokens.refreshToken,'secret');refreshed=true;return true;}};
  const provider={refresh:async()=>({portalId:'123',accessToken:'new-access',expiresIn:1800}),identity:async()=>({userId:'55'})};
  const reader=createCloserReader({store,provider,validateActor});
  assert.equal((await reader.access('team','closer')).accessToken,'new-access');
  refreshed=false;provider.identity=async()=>({userId:'99'});
  await assert.rejects(reader.access('team','closer'),/reconnect/);assert.equal(refreshed,false);
});
test('failed refresh, conflicting claim, or a disconnected binding returns no access',async()=>{
  const store={readCloserAccess:async()=>({ownerId:'5',generation:'old',expiresAt:'2020-01-01T00:00:00Z'}),claimCloserRefresh:async()=>({operation:'op',portalId:'123',hubUserId:'55',refreshToken:'secret'}),finishCloserRefresh:async()=>false};
  const provider={refresh:async()=>({portalId:'123',accessToken:'new',expiresIn:1800}),identity:async()=>({userId:'55'})};
  const reader=createCloserReader({store,provider,validateActor});
  await assert.rejects(reader.access('team','closer'),/reconnect/);
  provider.refresh=async()=>{throw Error('revoked');};await assert.rejects(reader.access('team','closer'),/revoked/);
  store.claimCloserRefresh=async()=>{throw Error('busy');};await assert.rejects(reader.access('team','closer'),/busy/);
});
test('provider denial or a replaced login prevents any result',async()=>{
  let calls=0;
  const store={readCloserAccess:async()=>({ownerId:'5',generation:++calls===1?'old':'new',accessToken:'personal'})};
  const ok=async()=>({ok:true,json:async()=>({total:0,results:[]})});
  await assert.rejects(createCloserReader({store,fetch:ok,validateActor}).read('team','closer'),/connection_changed/);
  await assert.rejects(createCloserReader({store,fetch:async()=>({ok:false,status:403}),validateActor}).read('team','closer'),/access_denied/);
});
for(const change of ['mapping revision','reassignment','deactivation','connection replacement']) {
  test('shared closer aborts before further reads after '+change,async()=>{
    let teamGeneration='team-one',bindingId='binding-one',active=true,assigned=true,requests=0;
    const store={readCloserAccess:async()=>({ownerId:'5',generation:'personal',teamGeneration,bindingId,portalId:'123',accessToken:'personal'})};
    const validateActor=async()=>{if(!active||!assigned)throw Error('hubspot_forbidden');};
    const fetch=async(url)=>{requests++;if(requests===1){
      if(change==='mapping revision')teamGeneration='team-two';
      if(change==='reassignment')assigned=false;
      if(change==='deactivation')active=false;
      if(change==='connection replacement')bindingId='binding-two';
      return {ok:true,json:async()=>({total:1,results:[{id:'42',properties:{hubspot_owner_id:'5'}}]})};
    } throw Error('unexpected extra request');};
    await assert.rejects(createCloserReader({store,fetch,validateActor}).read('team','closer'),/forbidden|connection_changed/);
    assert.equal(requests,1);
  });
}
test('reassignment between association pages and deactivation before contact batch stop access',async()=>{
  for(const scenario of ['reassignment','deactivation']) {
    let valid=true,requests=0;
    const store={readCloserAccess:async()=>({ownerId:'5',generation:'p',teamGeneration:'t',bindingId:'b',portalId:'123',accessToken:'personal'})};
    const fetch=async url=>{requests++;const pathname=new URL(url).pathname;
      if(pathname.endsWith('/meetings/search'))return {ok:true,json:async()=>({total:1,results:[{id:'42',properties:{hubspot_owner_id:'5'}}]})};
      if(pathname.endsWith('/associations/contacts')){valid=false;return {ok:true,json:async()=>scenario==='reassignment'?{results:[],paging:{next:{after:'next'}}}:{results:[{toObjectId:'7'}]}};}
      throw Error('contact batch must not run');};
    await assert.rejects(createCloserReader({store,fetch,validateActor:async()=>{if(!valid)throw Error('hubspot_forbidden');}}).read('team','closer'),/forbidden/);
    assert.equal(requests,2);
  }
});
test('profile change away and back changes revision and aborts an in-flight read',async()=>{
  let revision='one',requests=0;
  const store={readCloserAccess:async()=>({ownerId:'5',generation:'p',teamGeneration:'t',bindingId:'b',portalId:'123',accessToken:'personal'})};
  const fetch=async()=>{requests++;revision='two';return {ok:true,json:async()=>({total:1,results:[{id:'42',properties:{hubspot_owner_id:'5'}}]})};};
  await assert.rejects(createCloserReader({store,fetch,validateActor:async()=>({actorRevision:revision,managerRevision:'one'})}).read('team','closer'),/connection_changed/);
  assert.equal(requests,1);
});
