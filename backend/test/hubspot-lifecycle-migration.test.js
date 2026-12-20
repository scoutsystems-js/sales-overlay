'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
let PGlite;
try { ({ PGlite } = require('@electric-sql/pglite')); } catch (_) { /* optional local test dependency */ }

test('migration executes and rejects replay, cross-team use and portal conflicts in isolated Postgres', { skip:!PGlite && 'PGlite is not installed' }, async () => {
  const db = new PGlite();
  const a = '11111111-1111-4111-8111-111111111111';
  const b = '22222222-2222-4222-8222-222222222222';
  const actor = '33333333-3333-4333-8333-333333333333';
  const state = 'a'.repeat(64), other = 'b'.repeat(64), browser = 'c'.repeat(64);
  try {
    await db.exec('create role anon; create role authenticated; create role service_role; create schema auth; create table auth.users(id uuid primary key); create table public.user_profiles(user_id uuid primary key, role text, active boolean);');
    await db.query('insert into auth.users(id) values ($1),($2),($3)', [a,b,actor]);
    await db.query('insert into public.user_profiles(user_id,role,active) values ($1,$3,true),($2,$3,true)', [a,b,'manager']);
    await db.exec(fs.readFileSync(path.join(__dirname,'../migrations/20261220021310_hubspot_lifecycle_storage.sql'),'utf8'));
    await db.query('select public.hubspot_begin($1,$2,$3,$4)',[a,a,state,browser]);
    assert.equal((await db.query('select public.hubspot_consume($1,$2,$3,$4) as ok',[b,a,state,browser])).rows[0].ok,false);
    assert.equal((await db.query('select public.hubspot_consume($1,$2,$3,$4) as ok',[a,a,state,browser])).rows[0].ok,true);
    assert.equal((await db.query('select public.hubspot_consume($1,$2,$3,$4) as ok',[a,a,state,browser])).rows[0].ok,false);
    const bind = 'select public.hubspot_bind($1,$2,$3,$4,$5,$6,$7,$8) as ok';
    const expires = '2035-01-01T00:00:00Z';
    assert.equal((await db.query(bind,[a,a,state,browser,'123','cipher-a','cipher-r',expires])).rows[0].ok,true);
    await db.query('select public.hubspot_begin($1,$2,$3,$4)',[b,b,other,browser]);
    await db.query('select public.hubspot_consume($1,$2,$3,$4)',[b,b,other,browser]);
    assert.equal((await db.query(bind,[b,b,other,browser,'123','cipher-a','cipher-r',expires])).rows[0].ok,false);
    const row = (await db.query('select generation from public.hubspot_team_connections where team_id=$1',[a])).rows[0];
    const operation = '44444444-4444-4444-8444-444444444444';
    assert.equal((await db.query('select * from public.hubspot_claim_refresh($1,$2,$3)',[a,row.generation,operation])).rows.length,1);
    await db.exec(fs.readFileSync(path.join(__dirname,'../migrations/20261220043800_hubspot_refresh_recovery.sql'),'utf8'));
    const recovery='d'.repeat(64);
    assert.equal((await db.query('select public.hubspot_begin_recovery($1,$2,$3,$4,$5) as ok',[a,a,row.generation,recovery,browser])).rows[0].ok,true);
    assert.equal((await db.query('select public.hubspot_finish_refresh($1,$2,$3,$4,$5,$6,$7) as ok',[a,row.generation,operation,'123','cipher-a','cipher-r',expires])).rows[0].ok,false);
    assert.equal((await db.query('select public.hubspot_consume($1,$2,$3,$4) as ok',[a,a,recovery,browser])).rows[0].ok,true);
    assert.equal((await db.query(bind,[a,a,recovery,browser,'999','cipher-a','cipher-r',expires])).rows[0].ok,false);
    assert.equal((await db.query(bind,[a,a,recovery,browser,'123','cipher-a','cipher-r',expires])).rows[0].ok,true);
    const replacement=(await db.query('select generation from public.hubspot_team_connections where team_id=$1',[a])).rows[0];
    assert.equal((await db.query('select public.hubspot_disconnect($1,$2) as ok',[a,replacement.generation])).rows[0].ok,true);
    assert.equal((await db.query('select public.hubspot_finish_refresh($1,$2,$3,$4,$5,$6,$7) as ok',[a,row.generation,operation,'123','cipher-a','cipher-r',expires])).rows[0].ok,false);
  } finally { await db.close(); }
});
