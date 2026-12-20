'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
test('call status renders only a confirmed HubSpot match and uses text nodes',async()=>{
  const script=fs.readFileSync(path.join(__dirname,'../web/js/scout-hubspot-call-status.js'),'utf8');
  const element=()=>({children:[],isConnected:true,appendChild(child){this.children.push(child);}});
  const host=element(), win={ScoutAuth:{authHeader:()=>({})}};
  let payload={state:'matched',meetingStatus:'no show',observedAt:new Date().toISOString()};
  vm.runInNewContext(script,{window:win,document:{createElement:element},fetch:async()=>({ok:true,json:async()=>payload}),encodeURIComponent,Date,setTimeout:()=>0});
  await win.ScoutHubSpotCallStatus.mount(host,'id');
  assert.match(host.children[0].children[0].textContent,/HubSpot meeting status: no show/);
  assert.match(host.children[0].children[1].textContent,/not Scout/);
  const empty=element();payload={state:'ambiguous'};await win.ScoutHubSpotCallStatus.mount(empty,'id');assert.equal(empty.children.length,0);
  const stale=element();payload={state:'matched',meetingStatus:'no show',observedAt:'2020-01-01T00:00:00Z'};await win.ScoutHubSpotCallStatus.mount(stale,'id');assert.equal(stale.children.length,0);
});
