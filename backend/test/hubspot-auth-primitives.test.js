'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createState, verifyState, sealToken, openToken } = require('../lib/hubspot-auth-primitives');
const key = Buffer.alloc(32,7).toString('base64');

test('OAuth state is random and bound to the initiating browser, actor, team and expiry', () => {
  const now=Date.now();
  const first=createState({actorId:'a',teamId:'t',now});
  const next=createState({actorId:'a',teamId:'t',now});
  assert.notEqual(first.browserState,next.browserState);
  assert.notEqual(first.record.stateHash,first.browserState);
  assert.equal(verifyState(first.record,{browserState:first.browserState,callbackState:first.browserState,actorId:'a',teamId:'t',now}),true);
  for(const patch of [{browserState:next.browserState},{callbackState:next.browserState},{actorId:'b'},{teamId:'other'},{now:now+600001}]) {
    assert.equal(verifyState(first.record,{browserState:first.browserState,callbackState:first.browserState,actorId:'a',teamId:'t',now,...patch}),false);
  }
});

test('encrypted tokens are bound to the precise team and portal and reject tampering', () => {
  const token=sealToken('private-token',{teamId:'team-a',portalId:'123',key});
  assert.doesNotMatch(token,/private-token/);
  assert.equal(openToken(token,{teamId:'team-a',portalId:'123',key}),'private-token');
  assert.throws(()=>openToken(token,{teamId:'team-b',portalId:'123',key}));
  assert.throws(()=>openToken(token,{teamId:'team-a',portalId:'456',key}));
  assert.throws(()=>openToken(token.slice(0,-4)+'AAAA',{teamId:'team-a',portalId:'123',key}));
  assert.throws(()=>sealToken('token',{teamId:'team-a',portalId:'123',key:'bad'}));
});
