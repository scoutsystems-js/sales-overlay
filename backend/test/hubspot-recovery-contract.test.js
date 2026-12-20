'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const read=p=>fs.readFileSync(path.join(__dirname,'..',p),'utf8');
test('recovery SQL invalidates old operations and requires the same portal',()=>{
  const sql=read('migrations/20261220043800_hubspot_refresh_recovery.sql');
  assert.match(sql,/generation=gen_random_uuid\(\),refresh_operation=gen_random_uuid\(\)/);
  assert.match(sql,/current_state='refreshing' and current_portal is distinct from p_portal/);
  assert.match(sql,/s\.generation<>g/);
  assert.match(sql,/grant execute on function public\.hubspot_begin_recovery[\s\S]*to service_role/);
});
test('new binding causes owner and personal mappings to require revalidation',()=>{
  assert.match(read('migrations/20261220023120_hubspot_owner_mapping.sql'),/before update of portal_id[\s\S]*hubspot_rotate_binding/);
  assert.match(read('lib/hubspot-lifecycle-store.js'),/\.eq\('binding_id',current\.binding_id\)/);
  assert.match(read('lib/hubspot-lifecycle-store.js'),/row\.binding_id!==current\.binding_id/);
  assert.doesNotMatch(read('web/js/scout-hubspot-account.js'),/if\(status\.state==='refreshing'\)await call\('\/hubspot\/connection'/);
});
