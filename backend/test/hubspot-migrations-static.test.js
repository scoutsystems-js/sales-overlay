'use strict';
// Static checks only: these do not execute SQL or establish permission behavior.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const names=['20261220021310_hubspot_lifecycle_storage.sql','20261220023120_hubspot_owner_mapping.sql','20261220023532_hubspot_sync_snapshot.sql','20261220024306_hubspot_shared_closer_identity.sql'];
test('all four local migrations declare server-only access and invoker-rights functions',()=>{
  for(const name of names){
    const sql=fs.readFileSync(path.join(__dirname,'../migrations',name),'utf8');
    assert.match(sql,/enable row level security/i,name);
    assert.match(sql,/revoke all on public\./i,name);
    assert.match(sql,/grant all on public\..*service_role/i,name);
    assert.match(sql,/security invoker/i,name);
    assert.doesNotMatch(sql,/security definer/i,name);
  }
});
