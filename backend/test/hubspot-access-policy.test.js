'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { canInstall, canSeeRecord } = require('../lib/hubspot-access-policy');

test('only an active team owner can install their own explicit team', () => {
  const team = { keyId:'manager-a', memberIds:['manager-a','rep-a'] };
  assert.equal(canInstall({ id:'manager-a', role:'manager', active:true }, team), true);
  assert.equal(canInstall({ id:'rep-a', role:'user', active:true }, team), false);
  assert.equal(canInstall({ id:'manager-b', role:'manager', active:true }, team), false);
  assert.equal(canInstall({ id:'manager-a', role:'manager', active:false }, team), false);
  assert.equal(canInstall({ id:'manager-a', role:'owner' }, { keyId:null, memberIds:['manager-a'] }), false);
});

test('record visibility fails closed for unknown portal, owner, membership or mapping', () => {
  const context = { actor:{id:'rep-a',role:'user',active:true}, team:{keyId:'manager-a',memberIds:['manager-a','rep-a']}, binding:{teamId:'manager-a',portalId:'101'}, mapping:{'22':'rep-a'} };
  assert.equal(canSeeRecord(context, {portalId:'101', ownerId:'22'}), true);
  assert.equal(canSeeRecord(context, {portalId:'102', ownerId:'22'}), false);
  assert.equal(canSeeRecord(context, {portalId:'101', ownerId:null}), false);
  assert.equal(canSeeRecord({...context,mapping:{'22':'rep-b'}}, {portalId:'101', ownerId:'22'}), false);
  assert.equal(canSeeRecord({...context,actor:{id:'rep-b',role:'user',active:true}}, {portalId:'101', ownerId:'22'}), false);
  assert.equal(canSeeRecord({...context,binding:{teamId:'manager-b',portalId:'101'}}, {portalId:'101', ownerId:'22'}), false);
  assert.equal(canSeeRecord({...context,actor:{id:'manager-a',role:'manager',active:true}}, {portalId:'101', ownerId:'22'}), true);
  assert.equal(canSeeRecord({...context,actor:{id:'manager-a',role:'manager',active:true},mapping:{}}, {portalId:'101', ownerId:'22'}), false);
});
