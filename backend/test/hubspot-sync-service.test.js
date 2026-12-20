'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHubSpotSyncService}=require('../lib/hubspot-sync-service');
function fixture() {
  let status='never',saved=null,fail=false,refreshes=0,failRefresh=false,expires='2035-01-01T00:00:00Z';
  const current={state:'active',generation:'g',binding_id:'b',portal_id:'1'};
  const store={status:async()=>({...current,expires_at:expires}),ownerIds:async()=>['5'],readAccess:async()=>({portalId:'1',accessToken:'token'}),
    claimRefresh:async()=>({operation:'op',portalId:'1',refreshToken:'refresh'}),finishRefresh:async()=>{expires='2035-01-01T00:00:00Z';return true;},
    startSync:async()=>{status='syncing';saved=null;return 'op';},finishSync:async(_t,_c,_o,_op,data)=>{saved=data;status='complete';return true;},failSync:async()=>{status='failed';},
    readSnapshot:async()=>{if(status!=='complete')throw Error('not_current');return {data:saved,completedAt:'2026-12-20T12:00:00Z'};}};
  const fetch=async url=>{if(fail)throw Error('down');return {ok:true,json:async()=>url.includes('/contacts?')?{results:[{id:'7',properties:{email:'john@example.test'}}]}:url.includes('/meetings?')?{results:[{id:'42',properties:{hubspot_owner_id:'5',hs_meeting_outcome:'NO_SHOW'}}]}:{id:'42',associations:{contacts:{results:[{id:'7'}]}}}};};
  const provider={refresh:async()=>{refreshes++;if(failRefresh)throw Error('provider secret');return {portalId:'1',accessToken:'new',refreshToken:'new',expiresIn:1800};}};
  return {service:createHubSpotSyncService({store,provider,fetch}),fail:()=>{fail=true;},recover:()=>{fail=false;},expire:()=>{expires='2020-01-01T00:00:00Z';},failRefresh:()=>{failRefresh=true;},status:()=>status,refreshes:()=>refreshes};
}
test('sync publishes only complete data, fails closed, and can retry',async()=>{
  const f=fixture();await f.service.sync('team');assert.equal((await f.service.current('team')).data.meetings.length,1);
  f.fail();await assert.rejects(f.service.sync('team'));assert.equal(f.status(),'failed');await assert.rejects(f.service.current('team'),/not_current/);
  f.recover();await f.service.sync('team');assert.equal(f.status(),'complete');
});
test('expired access is refreshed before a sync',async()=>{const f=fixture();f.expire();await f.service.sync('team');assert.equal(f.refreshes(),1);});
test('refresh failure requires reconnect and does not expose provider details',async()=>{const f=fixture();f.expire();f.failRefresh();await assert.rejects(f.service.sync('team'),{message:'hubspot_reconnect_required'});});
