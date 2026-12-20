'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateIsolation, validateInputs, cleanupReport } = require('../scripts/hubspot-disposable-postgres');
const valid = () => ({ Mounts:[], HostConfig:{ NetworkMode:'none', PortBindings:{}, Privileged:false, ReadonlyRootfs:true,
  Binds:[], Mounts:[], Tmpfs:{'/var/lib/postgresql/data':'rw,size=256m','/run/postgresql':'rw,size=16m','/tmp':'rw,size=16m'},
  Memory:536870912, NanoCpus:1000000000, PidsLimit:128, RestartPolicy:{Name:'no'} } });

test('container inspection rejects networking, persistent storage and altered resource limits', () => {
  assert.doesNotThrow(()=>validateIsolation(valid()));
  for (const change of [
    c=>{c.HostConfig.NetworkMode='bridge';}, c=>{c.HostConfig.PortBindings={'5432/tcp':[{}]};},
    c=>{c.HostConfig.Binds=['/tmp:/data'];}, c=>{c.Mounts=[{Type:'volume',Destination:'/data'}];},
    c=>{delete c.HostConfig.Tmpfs['/var/lib/postgresql/data'];}, c=>{c.HostConfig.Tmpfs['/tmp']='rw';}, c=>{c.HostConfig.ReadonlyRootfs=false;},
    c=>{c.HostConfig.Privileged=true;}, c=>{c.HostConfig.Memory=0;}, c=>{c.HostConfig.NanoCpus=0;},
    c=>{c.HostConfig.PidsLimit=0;}, c=>{c.HostConfig.RestartPolicy.Name='always';},
  ]) { const fixture=valid();change(fixture);assert.throws(()=>validateIsolation(fixture),/isolation/); }
});

test('cleanup verifies removal and reports leftover owned storage without deleting volumes',()=>{
  const calls=[];const run=args=>{calls.push(args);if(args[0]==='rm')return '';if(args[0]==='ps')return '';if(args[0]==='volume')return 'test-volume\n';throw Error('unexpected');};
  const issues=cleanupReport({run,id:'owned',mark:'fixture',inspect:()=>({Mounts:[{Type:'volume',Name:'test-volume'}]})});
  assert.match(issues.join(' '),/Remaining attached volumes.*test-volume/);
  assert.deepEqual(calls.map(c=>c[0]),['rm','ps','volume']);
  assert.equal(calls.some(c=>c[0]==='volume'&&c[1]==='rm'),false);
});
test('cleanup reports create-timeout leftovers and failures without deleting unknown containers',()=>{
  const calls=[];const run=args=>{calls.push(args);if(args[0]==='ps')return 'unknown-id';if(args[0]==='inspect')return JSON.stringify([{Config:{Labels:{'scout.disposable':'fixture'}},Mounts:[{Type:'volume',Name:'orphan'}]}]);if(args[0]==='volume')return 'orphan';throw Error('unexpected');};
  const issues=cleanupReport({run,id:null,mark:'fixture',attempted:true,inspect:()=>{throw Error('unused');}});
  assert.match(issues.join(' '),/Remaining labelled containers.*unknown-id/);assert.match(issues.join(' '),/orphan/);
  assert.match(issues.join(' '),/unattached anonymous storage cannot be ruled out/);
  assert.equal(calls.some(c=>c[0]==='rm'),false);
  const failed=cleanupReport({run:()=>{throw Error('daemon offline');},id:'owned',mark:'fixture',inspect:()=>{throw Error('offline');}});
  assert.match(failed.join(' '),/Could not verify or remove/);assert.match(failed.join(' '),/Could not verify labelled/);
});

test('only the fixed disposable invocation is accepted and database targets are rejected', () => {
  const args=['node','script','--run-disposable'];
  assert.doesNotThrow(()=>validateInputs(args,{}));
  assert.throws(()=>validateInputs(['node','script'],{}));
  assert.throws(()=>validateInputs([...args,'postgres://example'],{}));
  for (const key of ['DATABASE_URL','PGHOST','PGHOSTADDR','PGPORT','PGDATABASE','PGSERVICE','DOCKER_HOST','DOCKER_CONTEXT','DOCKER_CONFIG']) {
    assert.throws(()=>validateInputs(args,{[key]:'synthetic-value'}));
  }
});
