'use strict';

// REVIEW ONLY: never run this against an existing container or database.
// It accepts no target, image, SQL, port, volume or Docker-context arguments.
const { execFileSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
// Docker Hub's published multi-platform index for postgres:16.16-bookworm.
// Re-review and deliberately change this digest when updating the image.
const IMAGE = 'postgres@sha256:0c3a51a45c1223b934346360b8aed8b9bc3e44a832de817d5bd2d525eccb9129';
const DOCKER = '/usr/local/bin/docker';
const MARK = crypto.randomBytes(16).toString('hex');
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const OP = '44444444-4444-4444-8444-444444444444';
const S = 'a'.repeat(64), T = 'b'.repeat(64), COOKIE = 'c'.repeat(64);
let container, creationAttempted=false;

function docker(args, input) {
  return execFileSync(DOCKER, args, { input, encoding:'utf8', timeout:30000, stdio:['pipe','pipe','pipe'] }).trim();
}
function validateInputs(argv,env) {
  if (argv.length !== 3 || argv[2] !== '--run-disposable') throw Error('Explicit --run-disposable is required; no other arguments are accepted.');
  if (['DOCKER_HOST','DOCKER_CONTEXT','DOCKER_CONFIG','DATABASE_URL','PGHOST','PGHOSTADDR','PGPORT','PGDATABASE','PGSERVICE'].some(k => env[k])) throw Error('Docker or database environment overrides are not accepted.');
}
function refuseUnsafe() {
  validateInputs(process.argv,process.env);
  if (docker(['context','show']) !== 'desktop-linux') throw Error('Only the local Docker Desktop context is accepted.');
  const context=JSON.parse(docker(['context','inspect','desktop-linux']));
  if (context.length !== 1 || context[0]?.Endpoints?.docker?.Host !== 'unix://' + path.join(os.homedir(),'.docker/run/docker.sock')) throw Error('Docker endpoint is not the expected local Desktop socket.');
  const images=JSON.parse(docker(['image','inspect',IMAGE]));
  const image=images[0];
  if (images.length !== 1 || !image?.RepoDigests?.includes(IMAGE) || image.Os !== 'linux') throw Error('The exact cached Docker Official image digest is required; no pull is attempted.');
  const volumes=Object.keys(image.Config?.Volumes || {});
  if (volumes.length !== 1 || volumes[0] !== '/var/lib/postgresql/data') throw Error('Unexpected image volume configuration.');
  return image.Id;
}
function ownedContainer() {
  if (!container || !/^[a-f0-9]{64}$/.test(container)) throw Error('No owned disposable container.');
  const inspected=JSON.parse(docker(['inspect',container]));
  const c=inspected[0];
  if (inspected.length!==1 || c.Id!==container || c.Config?.Labels?.['scout.disposable']!==MARK) throw Error('Disposable container identity verification failed.');
  return c;
}
function inspectOwn() {
  const c=ownedContainer();
  validateIsolation(c);
}
function validateIsolation(c) {
  const h=c.HostConfig || {}, tmp=h.Tmpfs || {};
  const expected=['/var/lib/postgresql/data','/run/postgresql','/tmp'];
  if (h.NetworkMode!=='none' || Object.keys(h.PortBindings || {}).length || h.Privileged || !h.ReadonlyRootfs
      || (h.Binds || []).length || (h.Mounts || []).length || (c.Mounts || []).some(m=>m.Type!=='tmpfs' || !expected.includes(m.Destination))
      || Object.keys(tmp).sort().join('|')!==expected.sort().join('|') || h.Memory!==536870912
      || tmp['/var/lib/postgresql/data']!=='rw,size=256m' || tmp['/run/postgresql']!=='rw,size=16m' || tmp['/tmp']!=='rw,size=16m'
      || h.NanoCpus!==1000000000 || h.PidsLimit!==128 || h.RestartPolicy?.Name!=='no') throw Error('Container isolation verification failed.');
}
function psql(sql) {
  inspectOwn();
  return docker(['exec','-i',container,'psql','-X','-v','ON_ERROR_STOP=1','-qAt','-U','postgres','-d','postgres'],sql+'\n');
}
function session(sql) {
  inspectOwn();
  const child=spawn(DOCKER,['exec','-i',container,'psql','-X','-v','ON_ERROR_STOP=1','-qAt','-U','postgres','-d','postgres'],{stdio:['pipe','pipe','pipe']});
  let out='',err='';
  const timer=setTimeout(()=>child.kill('SIGKILL'),20000);
  child.stdout.on('data',x=>{out+=x;});child.stderr.on('data',x=>{err+=x;});
  const done=new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',code=>{clearTimeout(timer);code===0?resolve(out.trim()):reject(Error('psql session failed: '+err));});});
  child.stdin.end(sql+'\n');
  return done;
}
// Hold a row in one session until Postgres reports the other session waiting
// on a lock. Both sessions are inside the owned disposable container.
async function lockedRace(lockSql, firstSql, secondSql) {
  inspectOwn();
  const blocker=spawn(DOCKER,['exec','-i',container,'psql','-X','-v','ON_ERROR_STOP=1','-qAt','-U','postgres','-d','postgres'],{stdio:['pipe','pipe','pipe']});
  let output='',errors='';
  const timer=setTimeout(()=>blocker.kill('SIGKILL'),20000);
  blocker.stdout.on('data',x=>{output+=x;});blocker.stderr.on('data',x=>{errors+=x;});
  const closed=new Promise((resolve,reject)=>{blocker.on('error',reject);blocker.on('close',code=>{clearTimeout(timer);code===0?resolve(output.trim()):reject(Error('lock session failed: '+errors));});});
  blocker.stdin.write("begin; select 'SCOUT_PID:' || pg_backend_pid(); "+lockSql+" select 'SCOUT_LOCKED';\n");
  for(let i=0;i<100 && !output.includes('SCOUT_LOCKED');i++) await new Promise(r=>setTimeout(r,50));
  if (!output.includes('SCOUT_LOCKED')) { blocker.kill(); await closed.catch(()=>{}); throw Error('Lock holder did not initialize.'); }
  const pidMatch=output.match(/SCOUT_PID:(\d+)/);
  if(!pidMatch) {blocker.kill();await closed.catch(()=>{});throw Error('Lock holder backend PID not observed.');}
  const blockerPid=Number(pidMatch[1]);
  const waiter=session(`set application_name='scout_disposable_waiter'; set statement_timeout='10s'; set role service_role; ${secondSql}`);
  let waiting=false;
  for(let i=0;i<100;i++) {
    if (scalar(`select count(*) from pg_stat_activity where application_name='scout_disposable_waiter' and pid<>${blockerPid} and wait_event_type='Lock' and ${blockerPid}=any(pg_blocking_pids(pid));`)==='1') { waiting=true;break; }
    await new Promise(r=>setTimeout(r,50));
  }
  blocker.stdin.end('set local role service_role; '+firstSql+'; commit;\n');
  const result=await Promise.all([closed,waiter]);
  if (!waiting) throw Error('Second session did not demonstrably wait on a lock.');
  return result;
}
function scalar(sql) { return psql(sql).split('\n').at(-1); }
function begin(team, state) { psql(`set role service_role; select public.hubspot_begin('${team}','${team}','${state}','${COOKIE}');`); }
function consume(team,state) { return scalar(`set role service_role; select public.hubspot_consume('${team}','${team}','${state}','${COOKIE}');`); }
function bind(team,state,portal) { return scalar(`set role service_role; select public.hubspot_bind('${team}','${team}','${state}','${COOKIE}','${portal}','synthetic-a','synthetic-r',now()+interval '1 hour');`); }
function generation(team) { return scalar(`select generation from public.hubspot_team_connections where team_id='${team}';`); }

async function main() {
  const imageId=refuseUnsafe();
  try {
    creationAttempted=true;
    container=docker(['create','--pull=never','--name','scout-hubspot-test-'+MARK,'--label','scout.disposable='+MARK,
      '--network','none','--read-only','--restart','no','--pids-limit','128','--log-driver','none','--memory','512m','--cpus','1',
      '--tmpfs','/var/lib/postgresql/data:rw,size=256m','--tmpfs','/run/postgresql:rw,size=16m','--tmpfs','/tmp:rw,size=16m',
      '-e','POSTGRES_PASSWORD=synthetic-only','-e','PGDATA=/var/lib/postgresql/data/pgdata',imageId]);
    inspectOwn();docker(['start',container]);
    let ready=false;
    for(let i=0;i<60;i++) { try { if (psql('select 1;')==='1') {ready=true;break;} } catch (_) {} await new Promise(r=>setTimeout(r,500)); }
    if (!ready) throw Error('Disposable PostgreSQL did not become ready.');
    psql(`create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create table auth.users(id uuid primary key);
      create table public.user_profiles(user_id uuid primary key references auth.users(id) on delete cascade, role text, active boolean, managed_by uuid);
      insert into auth.users values ('${A}'),('${B}'),('${C}');
      insert into public.user_profiles values ('${A}','manager',true,null),('${B}','manager',true,null),('${C}','user',true,'${A}');
      grant select,update on public.user_profiles to service_role;`);
    psql(fs.readFileSync(path.join(__dirname,'../migrations/20261220021310_hubspot_lifecycle_storage.sql'),'utf8'));
    psql(fs.readFileSync(path.join(__dirname,'../migrations/20261220023120_hubspot_owner_mapping.sql'),'utf8'));
    psql(fs.readFileSync(path.join(__dirname,'../migrations/20261220023532_hubspot_sync_snapshot.sql'),'utf8'));
    psql(fs.readFileSync(path.join(__dirname,'../migrations/20261220024306_hubspot_shared_closer_identity.sql'),'utf8'));
    psql(fs.readFileSync(path.join(__dirname,'../migrations/20261220043800_hubspot_refresh_recovery.sql'),'utf8'));
    assert.equal(scalar("select has_table_privilege('anon','public.hubspot_team_connections','select');"),'f');
    assert.equal(scalar("select has_function_privilege('authenticated','public.hubspot_consume(uuid,uuid,text,text)','execute');"),'f');
    assert.equal(scalar("select has_function_privilege('service_role','public.hubspot_consume(uuid,uuid,text,text)','execute');"),'t');
    assert.equal(scalar("set role service_role; select has_table_privilege(current_user,'public.hubspot_oauth_states','select'); reset role;"),'t');
    let denied=false;
    try { psql('set role authenticated; select * from public.hubspot_team_connections;'); } catch (_) { denied=true; }
    assert.equal(denied,true);
    begin(A,S);
    assert.equal(scalar(`select public.hubspot_consume('${B}','${B}','${S}','${COOKIE}');`),'f');
    assert.equal(scalar(`select public.hubspot_consume('${A}','${A}','${S}','${'9'.repeat(64)}');`),'f');
    const expired='8'.repeat(64);begin(A,expired);
    psql(`update public.hubspot_oauth_states set expires_at=now()-interval '1 second' where state_hash='${expired}';`);
    assert.equal(consume(A,expired),'f');
    const once=await lockedRace(`select 1 from public.hubspot_oauth_states where state_hash='${S}' for update;`,
      `select public.hubspot_consume('${A}','${A}','${S}','${COOKIE}')`,
      `select public.hubspot_consume('${A}','${A}','${S}','${COOKIE}');`);
    assert.match(once[0],/\nt$/);assert.equal(once[1],'f');
    begin(B,T);assert.equal(consume(B,T),'t');
    const collision=await lockedRace(`select public.hubspot_bind('${A}','${A}','${S}','${COOKIE}','123','a','r',now()+interval '1 hour');`,
      'select 1',`select public.hubspot_bind('${B}','${B}','${T}','${COOKIE}','123','a','r',now()+interval '1 hour');`);
    assert.match(collision[0],/\nt\nSCOUT_LOCKED/);assert.equal(collision[1],'f');
    psql(`update public.user_profiles set role='admin' where user_id='${B}';`);
    assert.equal(bind(B,T,'456'),'f');
    psql(`update public.user_profiles set role='manager' where user_id='${B}';`);
    const roleState='f'.repeat(64);begin(B,roleState);assert.equal(consume(B,roleState),'t');
    const roleRace=await lockedRace(`select 1 from public.user_profiles where user_id='${B}' for update;`,
      `update public.user_profiles set role='admin' where user_id='${B}'`,
      `select public.hubspot_bind('${B}','${B}','${roleState}','${COOKIE}','789','a','r',now()+interval '1 hour');`);
    assert.equal(roleRace[1],'f');
    assert.equal(bind(B,T,'456'),'f');
    const claimGeneration=generation(A), op2='55555555-5555-4555-8555-555555555555';
    assert.equal(scalar(`set role service_role; select public.hubspot_set_team_owners('${A}','${claimGeneration}','123',array['5']);`),'t');
    const oldBinding=scalar(`select binding_id from public.hubspot_team_connections where team_id='${A}';`);
    const claims=await lockedRace(`select 1 from public.hubspot_team_connections where team_id='${A}' for update;`,
      `select count(*) from public.hubspot_claim_refresh('${A}','${claimGeneration}','${OP}')`,
      `select count(*) from public.hubspot_claim_refresh('${A}','${claimGeneration}','${op2}');`);
    assert.match(claims[0],/\n1$/);assert.equal(claims[1],'0');
    const recovery='7'.repeat(64);
    assert.equal(scalar(`set role service_role; select public.hubspot_begin_recovery('${A}','${A}','${claimGeneration}','${recovery}','${COOKIE}');`),'t');
    assert.equal(scalar(`select state from public.hubspot_team_connections where team_id='${A}';`),'refreshing');
    assert.equal(scalar(`select binding_id from public.hubspot_team_connections where team_id='${A}';`),oldBinding);
    assert.equal(scalar(`set role service_role; select public.hubspot_finish_refresh('${A}','${claimGeneration}','${OP}','123','a','r',now()+interval '1 hour');`),'f');
    assert.equal(consume(A,recovery),'t');assert.equal(bind(A,recovery,'999'),'f');assert.equal(bind(A,recovery,'123'),'t');
    assert.notEqual(scalar(`select binding_id from public.hubspot_team_connections where team_id='${A}';`),oldBinding);
    assert.equal(scalar(`select count(*) from public.hubspot_team_owners o join public.hubspot_team_connections c using(team_id) where o.team_id='${A}' and o.binding_id=c.binding_id;`),'0');
    const teamGeneration=generation(A);
    assert.equal(scalar(`set role service_role; select public.hubspot_set_team_owners('${A}','${teamGeneration}','123',array['5']);`),'t');
    const closerGeneration='66666666-6666-4666-8666-666666666666';
    psql(`insert into public.hubspot_closer_identity(user_id,team_id,portal_id,binding_id,owner_id,hub_user_id,access_ciphertext,refresh_ciphertext,expires_at,token_generation) select '${C}','${A}','123',binding_id,'5','55','synthetic-a','synthetic-r',now()+interval '1 hour','${closerGeneration}' from public.hubspot_team_connections where team_id='${A}';`);
    const closerClaims=await lockedRace(`select 1 from public.hubspot_closer_identity where user_id='${C}' for update;`,
      `select count(*) from public.hubspot_claim_closer_refresh('${A}','${C}','${closerGeneration}','${OP}')`,
      `select count(*) from public.hubspot_claim_closer_refresh('${A}','${C}','${closerGeneration}','${op2}');`);
    assert.match(closerClaims[0],/\n1$/);assert.equal(closerClaims[1],'0');
    assert.equal(scalar(`set role service_role; select count(*) from public.hubspot_claim_closer_refresh('${B}','${C}','${closerGeneration}','${op2}');`),'0');
    const g=generation(A);
    assert.equal(scalar(`select count(*) from public.hubspot_claim_refresh('${A}','${g}','${OP}');`),'1');
    const race=await lockedRace(`select 1 from public.user_profiles where user_id='${A}' for update;`,
      `select public.hubspot_disconnect('${A}','${g}')`,
      `select public.hubspot_finish_refresh('${A}','${g}','${OP}','123','new-a','new-r',now()+interval '1 hour');`);
    assert.match(race[0],/\nt$/);assert.equal(race[1],'f');
    const current=generation(A);
    if (scalar(`select state from public.hubspot_team_connections where team_id='${A}';`)!=='disconnected') assert.equal(scalar(`select public.hubspot_disconnect('${A}','${current}');`),'t');
    assert.equal(scalar(`select public.hubspot_finish_refresh('${A}','${g}','${OP}','123','stale-a','stale-r',now()+interval '1 hour');`),'f');
    // Two separately consumed callbacks targeting the same team generation:
    // at most one replacement can win, even when their portals differ.
    const d='d'.repeat(64), e='e'.repeat(64);
    begin(A,d);begin(A,e);assert.equal(consume(A,d),'t');assert.equal(consume(A,e),'t');
    const replacements=await lockedRace(`select 1 from public.user_profiles where user_id='${A}' for update;`,
      `select public.hubspot_bind('${A}','${A}','${d}','${COOKIE}','901','a','r',now()+interval '1 hour')`,
      `select public.hubspot_bind('${A}','${A}','${e}','${COOKIE}','902','a','r',now()+interval '1 hour');`);
    assert.match(replacements[0],/\nt$/);assert.equal(replacements[1],'f');
    // Pre-migration snapshots represent older, possibly broader evidence.
    psql(`update public.user_profiles set role='manager' where user_id='${B}';`);
    assert.equal(bind(B,T,'456'),'t');
    function owners(team,portal,values) {
      const g0=generation(team);
      return scalar(`set role service_role; select public.hubspot_set_team_owners('${team}','${g0}','${portal}',${values});`);
    }
    function binding(team) {return scalar(`select binding_id from public.hubspot_team_connections where team_id='${team}';`);}
    function start(team,portal,operation) {return scalar(`set role service_role; select public.hubspot_start_sync('${team}','${generation(team)}','${portal}','${binding(team)}',array['5'],'${operation}');`);}
    function finish(team,portal,g,b,operation) {return scalar(`set role service_role; select public.hubspot_finish_sync('${team}','${g}','${portal}','${b}',array['5'],'${operation}','synthetic-snapshot');`);}
    assert.equal(owners(A,'901',"array['5']"),'t');assert.equal(owners(B,'456',"array['5']"),'t');
    for(const [team,portal] of [[A,'901'],[B,'456']]) {const g0=generation(team),b0=binding(team);assert.equal(start(team,portal,OP),'t');assert.equal(finish(team,portal,g0,b0,OP),'t');}
    psql(fs.readFileSync(path.join(__dirname,'../migrations/20261220051036_hubspot_owner_snapshot_invalidation.sql'),'utf8'));
    for(const team of [A,B]) assert.equal(scalar(`select state || ':' || (snapshot_ciphertext is not null)::text from public.hubspot_sync_snapshots where team_id='${team}';`),'failed:true');
    const bg=generation(B),bb=binding(B);assert.equal(start(B,'456',OP),'t');assert.equal(finish(B,'456',bg,bb,OP),'t');
    const firstGeneration=generation(A),firstBinding=binding(A);
    assert.equal(start(A,'901',OP),'t');assert.equal(finish(A,'901',firstGeneration,firstBinding,OP),'t');
    assert.equal(owners(A,'901','array[]::text[]'),'t');
    const removedGeneration=generation(A);assert.notEqual(removedGeneration,firstGeneration);
    assert.equal(scalar(`select state || ':' || (snapshot_ciphertext is not null)::text from public.hubspot_sync_snapshots where team_id='${A}';`),'failed:true');
    assert.equal(owners(A,'901',"array['5']"),'t');assert.notEqual(generation(A),removedGeneration);
    assert.equal(scalar(`select state from public.hubspot_sync_snapshots where team_id='${A}';`),'failed');
    assert.equal(finish(A,'901',firstGeneration,firstBinding,OP),'f');
    assert.equal(scalar(`select state from public.hubspot_sync_snapshots where team_id='${B}';`),'complete');assert.equal(generation(B),bg);
    const raceGeneration=generation(A),raceBinding=binding(A);
    assert.equal(start(A,'901',op2),'t');
    const staleWrite=await lockedRace(`select 1 from public.user_profiles where user_id='${A}' for update;`,
      `select public.hubspot_set_team_owners('${A}','${raceGeneration}','901',array[]::text[]); select public.hubspot_set_team_owners('${A}',(select generation from public.hubspot_team_connections where team_id='${A}'),'901',array['5'])`,
      `select public.hubspot_finish_sync('${A}','${raceGeneration}','901','${raceBinding}',array['5'],'${op2}','stale-synthetic');`);
    assert.match(staleWrite[0],/\nt\nt$/);assert.equal(staleWrite[1],'f');
    assert.equal(scalar(`select state from public.hubspot_sync_snapshots where team_id='${A}';`),'failed');
    assert.equal(scalar(`select state from public.hubspot_sync_snapshots where team_id='${B}';`),'complete');assert.equal(generation(B),bg);
    psql(fs.readFileSync(path.join(__dirname,'../migrations/20261220052436_hubspot_profile_and_role_guard.sql'),'utf8'));
    assert.equal(scalar("select has_table_privilege('authenticated','public.hubspot_profile_revisions','select');"),'f');
    assert.equal(scalar("select has_table_privilege('service_role','public.hubspot_profile_revisions','select');"),'t');
    psql(`create function public.synthetic_try_owner_write(team uuid,g uuid) returns boolean language plpgsql set search_path='' as $$ begin return public.hubspot_set_team_owners(team,g,'901',array['5']); exception when others then return false; end $$;`);
    const guardGeneration=generation(A);
    const demotion=await lockedRace(`select 1 from public.user_profiles where user_id='${A}' for update;`,
      `update public.user_profiles set role='user' where user_id='${A}'`,
      `select public.synthetic_try_owner_write('${A}','${guardGeneration}');`);
    assert.equal(demotion[1],'f');
    const rev1=scalar(`select revision from public.hubspot_profile_revisions where user_id='${A}';`);
    assert.notEqual(generation(A),guardGeneration);
    assert.equal(scalar(`select public.synthetic_try_owner_write('${A}','${generation(A)}');`),'f');
    psql(`update public.user_profiles set role='manager' where user_id='${A}';`);
    const rev2=scalar(`select revision from public.hubspot_profile_revisions where user_id='${A}';`);assert.notEqual(rev1,rev2);
    assert.equal(scalar(`set role service_role; select public.hubspot_set_team_owners('${A}','${guardGeneration}','901',array['5']);`),'f');
    // Isolate the role change. A refresh would also prevent snapshot completion.
    const originalGeneration=generation(A),abaBinding=binding(A);
    assert.equal(start(A,'901',op2),'t');
    psql(`update public.user_profiles set role='user' where user_id='${A}'; update public.user_profiles set role='manager' where user_id='${A}';`);
    const restoredGeneration=generation(A);
    assert.notEqual(restoredGeneration,originalGeneration);
    assert.equal(binding(A),abaBinding);
    assert.equal(scalar(`select state from public.hubspot_team_connections where team_id='${A}';`),'active');
    assert.equal(finish(A,'901',originalGeneration,abaBinding,op2),'f');
    assert.equal(scalar(`select state from public.hubspot_sync_snapshots where team_id='${A}' and generation='${originalGeneration}' and operation_id='${op2}' and snapshot_ciphertext is null and completed_at is null;`),'syncing');
    assert.equal(scalar(`set role service_role; select public.hubspot_set_team_owners('${A}','${originalGeneration}','901',array['5']);`),'f');
    assert.equal(start(A,'901',OP),'t');
    assert.equal(finish(A,'901',restoredGeneration,abaBinding,OP),'t');
    assert.equal(scalar(`select state from public.hubspot_sync_snapshots where team_id='${A}' and generation='${restoredGeneration}' and operation_id='${OP}' and snapshot_ciphertext='synthetic-snapshot' and completed_at is not null;`),'complete');
    console.log('Active connection after manager restoration: stale snapshot rejected, fresh sync completed.');
    // Check refresh and OAuth separately, after the active snapshot case.
    const abaGeneration=generation(A),abaState='4'.repeat(64);
    begin(A,abaState);
    assert.equal(scalar(`set role service_role; select count(*) from public.hubspot_claim_refresh('${A}','${abaGeneration}','${OP}');`),'1');
    psql(`update public.user_profiles set role='user' where user_id='${A}'; update public.user_profiles set role='manager' where user_id='${A}';`);
    assert.notEqual(generation(A),abaGeneration);
    assert.equal(scalar(`set role service_role; select public.hubspot_finish_refresh('${A}','${abaGeneration}','${OP}','901','a','r',now()+interval '1 hour');`),'f');
    assert.equal(consume(A,abaState),'f');
    psql(`update public.user_profiles set active=false where user_id='${C}';`);
    const rev3=scalar(`select revision from public.hubspot_profile_revisions where user_id='${C}';`);
    psql(`update public.user_profiles set active=true where user_id='${C}';`);
    assert.notEqual(scalar(`select revision from public.hubspot_profile_revisions where user_id='${C}';`),rev3);
    const rev4=scalar(`select revision from public.hubspot_profile_revisions where user_id='${C}';`);
    psql(`update public.user_profiles set managed_by='${B}' where user_id='${C}'; update public.user_profiles set managed_by='${A}' where user_id='${C}';`);
    assert.notEqual(scalar(`select revision from public.hubspot_profile_revisions where user_id='${C}';`),rev4);
    // Account deletion must work with retained selections in each profile state.
    const deletionCases=[['77777777-7777-4777-8777-777777777777','1','700','active'],['88888888-8888-4888-8888-888888888888','2','800','inactive'],['99999999-9999-4999-8999-999999999999','3','900','demoted']];
    for(const [id,letter,portal,state] of deletionCases) {
      psql(`insert into auth.users values ('${id}'); insert into public.user_profiles values ('${id}','manager',true,null);`);
      const code=letter.repeat(64);begin(id,code);assert.equal(consume(id,code),'t');assert.equal(bind(id,code,portal),'t');
      assert.equal(owners(id,portal,"array['5']"),'t');const dg=generation(id),db=binding(id);
      assert.equal(start(id,portal,OP),'t');assert.equal(finish(id,portal,dg,db,OP),'t');
      if(state==='inactive')psql(`update public.user_profiles set active=false where user_id='${id}';`);
      if(state==='demoted')psql(`update public.user_profiles set role='user' where user_id='${id}';`);
      psql(`delete from auth.users where id='${id}';`);
      assert.equal(scalar(`select count(*) from public.hubspot_team_connections where team_id='${id}';`),'0');
      assert.equal(scalar(`select count(*) from public.hubspot_team_owners where team_id='${id}';`),'0');
      assert.equal(scalar(`select count(*) from public.hubspot_sync_snapshots where team_id='${id}';`),'0');
    }
    console.log('Synthetic SQL and concurrent connection checks passed.');
  } finally {
    cleanup();
  }
}
// Never remove an object discovered only by a label: a create timeout may have
// hidden its ID. Report it for inspection instead. Volume names are read only.
function cleanupReport({run,id,mark,inspect,attempted=false}) {
  const issues=[], volumes=[];
  const lines=s=>s.split('\n').map(x=>x.trim()).filter(Boolean);
  if(attempted && !id) issues.push('Container creation was attempted without a returned ID; unattached anonymous storage cannot be ruled out. Inspect Docker before retrying.');
  if(id) {
    try {
      const c=inspect();
      for(const mount of c.Mounts || []) if(mount.Type==='volume' && mount.Name) volumes.push(mount.Name);
      run(['rm','-f',id]);
    } catch (_) {issues.push('Could not verify or remove owned container '+id);}
  }
  try {
    const remaining=lines(run(['ps','-aq','--filter','label=scout.disposable='+mark]));
    if(remaining.length) issues.push('Remaining labelled containers: '+remaining.join(', '));
    for(const found of remaining) {
      try {
        const entries=JSON.parse(run(['inspect',found]));
        if(entries.length!==1 || entries[0]?.Config?.Labels?.['scout.disposable']!==mark) throw Error('identity');
        for(const mount of entries[0].Mounts || []) if(mount.Type==='volume' && mount.Name && !volumes.includes(mount.Name)) volumes.push(mount.Name);
      } catch (_) {issues.push('Could not inspect storage for labelled container '+found);}
    }
  } catch (_) {issues.push('Could not verify labelled container removal for scout.disposable='+mark);}
  if(volumes.length) {
    try {
      const all=new Set(lines(run(['volume','ls','-q'])));
      const remaining=volumes.filter(name=>all.has(name));
      if(remaining.length) issues.push('Remaining attached volumes (not removed): '+remaining.join(', '));
    } catch (_) {issues.push('Could not verify volumes attached to test container: '+volumes.join(', '));}
  }
  return issues;
}
function cleanup() {
  const issues=cleanupReport({run:docker,id:container,mark:MARK,inspect:ownedContainer,attempted:creationAttempted});
  if(issues.length) {for(const issue of issues) console.error(issue);process.exitCode=1;}
  else {console.log('Verified no labelled test container or observed attached volume remains.');container=null;}
}
if (require.main === module) {
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>{cleanup();process.exit(signal==='SIGINT'?130:143);});
  main().catch(error=>{console.error(error.message);process.exitCode=1;});
}
module.exports = { validateIsolation, validateInputs, cleanupReport };
