'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const web=path.join(__dirname,'../web');
function element() { return {children:[], textContent:'', hidden:true, appendChild(child){this.children.push(child);}, setAttribute(){}, addEventListener(){}}; }
async function tick() { await new Promise(resolve=>setImmediate(resolve)); }
async function account(availability) {
  const host=element(), requests=[];
  const context={window:{ScoutAuth:{authHeader:()=>({Authorization:'synthetic'})}},document:{createElement:element},fetch:async url=>{requests.push(url); if(url.endsWith('/availability')) {if(availability instanceof Error) throw availability; return {ok:true,json:async()=>({available:availability})};} return {ok:true,json:async()=>({connected:false})};}};
  vm.runInNewContext(fs.readFileSync(path.join(web,'js/scout-hubspot-account.js'),'utf8'),context);
  await context.window.ScoutHubSpotAccount.mount(host);
  return {host,requests};
}
async function meeting(availability) {
  const controls={hubspotMeetingControl:element(),hubspotMeetingForm:element(),hubspotMeetingResult:element()};
  const context={document:{getElementById:id=>controls[id]},localStorage:{getItem:()=>JSON.stringify({access_token:'synthetic'})},fetch:async()=>{if(availability instanceof Error)throw availability;return {ok:true,json:async()=>({available:availability})};}};
  vm.runInNewContext(fs.readFileSync(path.join(web,'js/scout-hubspot-meeting.js'),'utf8'),context);
  await tick();return controls.hubspotMeetingControl;
}
test('HubSpot account controls stay hidden when the gate is closed or unavailable',async()=>{
  for(const flag of [false,new Error('offline')]) {const result=await account(flag);assert.equal(result.host.children.length,0);assert.deepEqual(result.requests,['/hubspot/availability']);}
  const enabled=await account(true);assert.ok(enabled.host.children.length>0);assert.deepEqual(enabled.requests,['/hubspot/availability','/hubspot/status']);
});
test('Scout AI meeting control starts hidden and only opens on explicit availability',async()=>{
  assert.match(fs.readFileSync(path.join(web,'scout-ai.html'),'utf8'),/<details id="hubspotMeetingControl" hidden>/);
  for(const flag of [false,new Error('offline')]) assert.equal((await meeting(flag)).hidden,true);
  assert.equal((await meeting(true)).hidden,false);
});
