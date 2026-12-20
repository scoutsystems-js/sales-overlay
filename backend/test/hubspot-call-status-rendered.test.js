'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {renderComputed}=require('./helpers/electron-render');
test('confirmed HubSpot call status renders as text; ambiguous data renders nothing',()=>{
  const script=fs.readFileSync(path.join(__dirname,'../web/js/scout-hubspot-call-status.js'),'utf8');
  const html='<!doctype html><div id="one"></div><div id="two"></div><script>window.ScoutAuth={authHeader:()=>({})}; window.fetch=async u=>({ok:true,json:async()=>u.endsWith("one")?{state:"matched",meetingStatus:"no show",observedAt:new Date().toISOString()}:{state:"ambiguous"}});</script><script>'+script+'</script>';
  const result=renderComputed(html,`(async()=>{await ScoutHubSpotCallStatus.mount(document.getElementById('one'),'one');await ScoutHubSpotCallStatus.mount(document.getElementById('two'),'two');return {matched:document.getElementById('one').textContent,ambiguous:document.getElementById('two').textContent};})()`);
  assert.match(result.matched,/HubSpot meeting status: no show/);assert.match(result.matched,/not Scout/);assert.equal(result.ambiguous,'');
});
