'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createHubSpotRouter } = require('../routes/hubspot');
const { createMeetingService } = require('../lib/hubspot-meeting-service');
const { createCloserReader } = require('../lib/hubspot-closer-reader');
const scopedFixture = require('./helpers/hubspot-scoped-fixture');

async function fixture(t, options={}) {
  const states=new Map(), connections=new Map(), portals=new Set();
  const identities=new Map();
  if(options.shared){connections.set('manager',{state:'active',generation:'g',portalId:'123',portal_id:'123'});portals.add('123');}
  let seq=0, bindings=0, releaseRefresh, enteredRefresh;
  const entered=new Promise(resolve=>{enteredRefresh=resolve;});
  const hold=new Promise(resolve=>{releaseRefresh=resolve;});
  let pause=false, fail=false;
  const store={
    async profileRevision(){return 'revision';},
    async begin(team,actor) { const state=String.fromCharCode(97+seq++).repeat(43),browser=String.fromCharCode(109+seq).repeat(43);states.set(state,{team,actor,browser,used:false});return {state,browser}; },
    async beginRecovery(team,actor,generation) {const c=connections.get(team);if(!c||c.state!=='refreshing'||c.generation!==generation||team!==actor)throw Error('conflict');c.generation='recovery';return this.begin(team,actor);},
    async consume(team,actor,state,browser) { const s=states.get(state);if (!s || s.used || s.team!==team || s.actor!==actor || s.browser!==browser) return false;s.used=true;return true; },
    async bind(team,actor,state,browser,tokens) { const previous=connections.get(team);if(previous?.state==='refreshing'&&previous.portalId!==tokens.portalId)return false;if(portals.has(tokens.portalId)&&previous?.portalId!==tokens.portalId)return false;portals.add(tokens.portalId);connections.set(team,{state:'active',generation:bindings++?'replacement':'g',portalId:tokens.portalId,portal_id:tokens.portalId});return true; },
    async status(team) { const c=connections.get(team);return c ? {...c} : null; },
    async claimRefresh(team,generation) { const c=connections.get(team);if (!c || c.state!=='active' || c.generation!==generation) throw Error('busy');c.state='refreshing';return {operation:'op',portalId:c.portalId,refreshToken:'fixture'}; },
    async finishRefresh(team,generation,operation,tokens) { const c=connections.get(team);if (!c || c.generation!==generation || c.state!=='refreshing' || c.portalId!==tokens.portalId) return false;c.state='active';c.generation='next';return true; },
    async disconnect(team,generation) { const c=connections.get(team);if (!c || c.generation!==generation) return false;portals.delete(c.portalId);connections.delete(team);return true; },
    async readAccess(team) {return {portalId:connections.get(team).portal_id,accessToken:'fixture'};},
    async ownerIds(team) {return ['admin','rep','manager'].includes(team)?(options.selectedOwnerIds || ['5']):[];},
    async setOwnerIds(team,generation,portal,ids) {return ['admin','rep'].includes(team) && generation==='g' && portal==='123' && ids.includes('5');},
    async closerIdentity(team,user){return identities.get(team+':'+user) || null;},
    async readCloserAccess(team,user){if(!identities.has(team+':'+user))throw Error('not connected');return {ownerId:'5',generation:'personal-generation',accessToken:'personal-fixture'};},
    async bindCloser(team,user,state,browser,portal,owner,hubUser,access,refresh,expires){const s=states.get(state);if(team!=='manager'||user!=='rep'||!s?.used||s.browser!==browser||portal!=='123'||owner!=='5'||hubUser!=='55'||access!=='access'||refresh!=='refresh'||Date.parse(expires)<=Date.now())return false;identities.set(team+':'+user,owner);return true;},
    async unlinkCloser(team,user){identities.delete(team+':'+user);},
  };
  const provider={authorizationUrl:s=>'https://provider.example/?state='+s, exchange:async()=>{if(fail) throw Error('private provider response');return {portalId:options.portal||'123',accessToken:'access',refreshToken:'refresh',expiresIn:1800};},identity:async()=>({userId:'55'}),refresh:async()=>{if(pause){enteredRefresh();await hold;}return {portalId:'123',accessToken:'new',refreshToken:'new',expiresIn:1800};}};
  const config={redirectUri:'https://scout.example/hubspot/callback'};
  const fetchProvider=scopedFixture();
  const meetingService=createMeetingService({store,loadOwnerIds:team=>store.ownerIds(team),fetch:fetchProvider});
  const syncService={access:async team=>{const current=await store.status(team);if(!current)throw Error('missing');return {current,token:{portalId:current.portal_id,accessToken:'fixture'}};},current:async()=>{throw Error('shared closer must not use manager snapshot');}};
  const closerReader=createCloserReader({store,validateActor:async()=>{},fetch:async(url,options)=>{assert.equal(options.headers.Authorization,'Bearer personal-fixture');return fetchProvider(url,options);}});
  const app=express();app.use(express.json());app.use('/hubspot',createHubSpotRouter({pilotPolicy:()=>({}),pilotAllowed:()=>true,authenticate:(req,res,next)=>{const id=req.get('Authorization');if(!id)return res.status(401).end();req.user={id};next();},profile:options.profile || (async id=>({user_id:id,active:true,role:id==='rep'?'user':'manager',managed_by:options.shared && id==='rep'?'manager':null})),readOwners:async()=>options.owners || [{id:'5',name:'Example',userId:'55'}],runtime:()=>({store,provider,config,meetingService,syncService,closerReader})}));
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));t.after(()=>new Promise(r=>server.close(r)));
  const url='http://127.0.0.1:'+server.address().port+'/hubspot';
  async function begin(id='admin') {const response=await fetch(url+'/connect',{method:'POST',headers:{Authorization:id,Origin:'https://scout.example'}});const data=await response.json();return {response,state:new URL(data.url).searchParams.get('state'),cookie:response.headers.get('set-cookie').split(';')[0]};}
  const complete=(item,id='admin',cookie=item.cookie)=>fetch(url+'/complete',{method:'POST',headers:{Authorization:id,Origin:'https://scout.example',Cookie:cookie,'Content-Type':'application/json'},body:JSON.stringify({state:item.state,code:'sample'})});
  return {url,begin,complete,entered,releaseRefresh,setPause:()=>{pause=true;},setFail:()=>{fail=true;}};
}

test('completion needs same signed-in admin and browser, and rejects replay and portal collision',async t=>{
  const f=await fixture(t), first=await f.begin();
  assert.equal((await f.complete(first,'rep')).status,403);
  assert.equal((await f.complete(first,'other')).status,400);
  assert.equal((await f.complete(first,'admin','scout_hubspot_browser='+ 'z'.repeat(43))).status,400);
  assert.equal((await f.complete(first)).status,200);
  assert.equal((await f.complete(first)).status,400);
  const second=await f.begin('other');
  assert.equal((await f.complete(second,'other')).status,409);
});

test('provider errors are hidden from the response',async t=>{
  const f=await fixture(t), bad=await f.begin();f.setFail();
  const error=await f.complete(bad);assert.equal(error.status,503);assert.doesNotMatch(await error.text(),/private provider/);
});

test('disconnect wins over a delayed refresh in the synthetic store',async t=>{
  const f=await fixture(t), item=await f.begin();assert.equal((await f.complete(item)).status,200);f.setPause();
  const headers={Authorization:'admin',Origin:'https://scout.example'};
  const refresh=fetch(f.url+'/refresh',{method:'POST',headers});await f.entered;
  const stale=await fetch(f.url+'/connection',{method:'DELETE',headers});assert.equal(stale.status,409);
  assert.equal((await (await fetch(f.url+'/status',{headers})).json()).state,'refreshing');
  const disconnected=await fetch(f.url+'/connection',{method:'DELETE',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({intent:'disconnect'})});
  assert.equal(disconnected.status,200);assert.equal((await disconnected.json()).provider_revoked,false);
  f.releaseRefresh();assert.equal((await refresh).status,409);
});
test('explicit reconnect recovers a pending refresh without allowing its late completion',async t=>{
  const f=await fixture(t), initial=await f.begin();assert.equal((await f.complete(initial)).status,200);f.setPause();
  const headers={Authorization:'admin',Origin:'https://scout.example'};
  const refresh=fetch(f.url+'/refresh',{method:'POST',headers});await f.entered;
  const wrongOrigin=await fetch(f.url+'/connect',{method:'POST',headers:{...headers,Origin:'https://other.example'}});
  assert.equal(wrongOrigin.status,403);
  const other=await f.begin('other');assert.equal((await f.complete(other,'other')).status,409);
  const reconnect=await f.begin();
  assert.equal((await f.complete(reconnect)).status,200);
  // The old completion must not overwrite the newly bound connection.
  f.releaseRefresh();assert.equal((await refresh).status,409);
});
test('canceled or failed recovery keeps the connection blocked and invalidates the prior refresh',async t=>{
  const f=await fixture(t), initial=await f.begin();assert.equal((await f.complete(initial)).status,200);f.setPause();
  const headers={Authorization:'admin',Origin:'https://scout.example'};
  const refresh=fetch(f.url+'/refresh',{method:'POST',headers});await f.entered;
  await f.begin(); // canceled before completion
  let status=await (await fetch(f.url+'/status',{headers})).json();assert.equal(status.connected,false);assert.equal(status.state,'refreshing');
  const retry=await f.begin();f.setFail();assert.equal((await f.complete(retry)).status,503);
  status=await (await fetch(f.url+'/status',{headers})).json();assert.equal(status.connected,false);
  f.releaseRefresh();assert.equal((await refresh).status,409);
});
test('named meeting evidence is restricted to the authenticated admin team',async t=>{
  const f=await fixture(t), item=await f.begin();assert.equal((await f.complete(item)).status,200);
  const body=JSON.stringify({name:'John Smith',team:'other'});
  const headers={Authorization:'admin',Origin:'https://scout.example','Content-Type':'application/json'};
  const response=await fetch(f.url+'/meeting-status',{method:'POST',headers,body});
  assert.equal(response.status,200);const result=await response.json();
  assert.equal(result.meetings[0].meetingStatus,'no show');assert.equal(result.meetings[0].source,'hubspot');
  assert.equal((await fetch(f.url+'/meeting-status',{method:'POST',headers:{...headers,Authorization:'rep'},body})).status,403);
  assert.equal((await fetch(f.url+'/meeting-status',{method:'POST',headers:{...headers,Authorization:'other'},body})).status,503);
});
test('standalone closer controls remain blocked until durable role-purpose proof exists',async t=>{
  const f=await fixture(t);const response=await fetch(f.url+'/connect',{method:'POST',headers:{Authorization:'rep',Origin:'https://scout.example'}});
  assert.equal(response.status,403);
});
test('closer connection stays blocked when owner enrollment authority is unavailable',async t=>{
  const f=await fixture(t,{owners:[{id:'5',userId:'55'},{id:'6',userId:'55'}]});
  const response=await fetch(f.url+'/connect',{method:'POST',headers:{Authorization:'rep',Origin:'https://scout.example'}});assert.equal(response.status,403);
});
test('shared closer remains blocked despite a legacy team selection',async t=>{
  const f=await fixture(t,{shared:true});
  const response=await fetch(f.url+'/connect',{method:'POST',headers:{Authorization:'rep',Origin:'https://scout.example'}});assert.equal(response.status,403);
});
test('a closer cannot start a different-portal login while enrollment is blocked',async t=>{
  const f=await fixture(t,{shared:true,portal:'999'});
  const response=await fetch(f.url+'/connect',{method:'POST',headers:{Authorization:'rep',Origin:'https://scout.example'}});assert.equal(response.status,403);
  const lookup=await fetch(f.url+'/meeting-status',{method:'POST',headers:{Authorization:'rep',Origin:'https://scout.example','Content-Type':'application/json'},body:JSON.stringify({name:'John Smith'})});
  assert.equal(lookup.status,403);
});
test('only owners returned by the connected portal may be selected',async t=>{
  const f=await fixture(t), item=await f.begin();assert.equal((await f.complete(item)).status,200);
  const headers={Authorization:'admin',Origin:'https://scout.example','Content-Type':'application/json'};
  const save=ids=>fetch(f.url+'/owners',{method:'POST',headers,body:JSON.stringify({ownerIds:ids})});
  assert.equal((await save(['999'])).status,400);
  assert.equal((await save(['5'])).status,200);
  assert.equal((await fetch(f.url+'/owners',{headers:{Authorization:'rep'}})).status,403);
});
test('another Scout team owner in the same portal cannot be selected',async t=>{
  const f=await fixture(t,{owners:[{id:'5',userId:'55'},{id:'6',userId:'66'}]}),item=await f.begin();assert.equal((await f.complete(item)).status,200);
  const headers={Authorization:'admin',Origin:'https://scout.example','Content-Type':'application/json'};
  const response=await fetch(f.url+'/owners',{method:'POST',headers,body:JSON.stringify({ownerIds:['5','6']})});assert.equal(response.status,400);
  const list=await (await fetch(f.url+'/owners',{headers})).json();assert.deepEqual(list.owners.map(x=>x.id),['5']);
});
test('demoted manager cannot read a previous manager collection',async t=>{
  let role='manager';const f=await fixture(t,{selectedOwnerIds:['5','6'],profile:async id=>({user_id:id,active:true,role,managed_by:null})});
  const item=await f.begin();assert.equal((await f.complete(item)).status,200);role='user';
  const response=await fetch(f.url+'/meeting-status',{method:'POST',headers:{Authorization:'admin',Origin:'https://scout.example','Content-Type':'application/json'},body:JSON.stringify({name:'John Smith'})});assert.equal(response.status,403);
  for(const [method,route] of [['GET','/status'],['POST','/connect'],['POST','/sync'],['POST','/refresh'],['DELETE','/connection']]) {
    assert.equal((await fetch(f.url+route,{method,headers:{Authorization:'admin',Origin:'https://scout.example','Content-Type':'application/json'},...(method==='DELETE'?{body:JSON.stringify({intent:'disconnect'})}:{})})).status,403);
  }
});
