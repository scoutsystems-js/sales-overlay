'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const followups = require('../routes/followups');

test('follow-up records keep Scout outcome meanings distinct', function () {
  assert.equal(followups._recordStatus('follow_up'), 'follow_up');
  assert.equal(followups._recordStatus('closed'), 'closed');
  assert.equal(followups._recordStatus('lost'), 'lost');
  assert.equal(followups._recordStatus(null), 'needs_review');
});

test('personal Follow-ups is self-scoped and stores an append-only next-step history', function () {
  const route = fs.readFileSync(path.join(__dirname, '../routes/followups.js'), 'utf8');
  const auth = fs.readFileSync(path.join(__dirname, '../routes/auth.js'), 'utf8');
  const migration = fs.readFileSync(path.join(__dirname, '../migrations/084_closer_followup_updates.sql'), 'utf8');
  assert.match(route, /\.eq\('user_id', req\.user\.id\)/);
  assert.match(route, /\.eq\('user_id', userId\)/);
  assert.match(route, /requirePersonalCloserWorkspace/);
  assert.doesNotMatch(route, /requireRole\('user'\)/);
  assert.match(auth, /has_personal_closer_workspace/);
  assert.match(route, /closingLikelihood/);
  assert.match(route, /buyingSignalCounts/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.prospect_followup_updates/);
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/);
  assert.doesNotMatch(migration, /cash_collected/i);
});

test('Follow-ups appears for anyone with a personal closer workspace', function () {
  const html = fs.readFileSync(path.join(__dirname, '../web/dashboard.html'), 'utf8');
  assert.match(html, /id="navFollowups"/);
  assert.match(html, /state\.me\.has_personal_closer_workspace/);
  assert.match(html, /function renderFollowups\(\)/);
  assert.match(html, /openCallReview\(/);
  assert.match(html, /Likelihood of closing/);
  assert.doesNotMatch(html, /<th>Contact<\/th>/);
});
