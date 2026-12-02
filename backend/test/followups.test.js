'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const followups = require('../routes/followups');
const { stripComments, fnBody } = require('./helpers/strip-comments');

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

test('Follow-ups lets a closer sort date and closing likelihood in either direction', function () {
  const html = stripComments(fs.readFileSync(path.join(__dirname, '../web/dashboard.html'), 'utf8'));
  assert.match(html, /followupSort: \{ key: 'date', direction: 'desc' \}/);
  assert.match(html, /function sortFollowups\(records\)/);
  assert.match(html, /function setFollowupSort\(key\)/);
  assert.match(html, /followupSortHeader\('date', 'Date'\)/);
  assert.match(html, /followupSortHeader\('likelihood', 'Likelihood of closing'\)/);
  assert.match(html, /current\.direction === 'asc' \? 'desc' : 'asc'/);

  const records = [
    { prospect_name: 'Later', last_call_at: '2026-12-04T12:00:00Z', closing_likelihood: 8.7 },
    { prospect_name: 'Earlier', last_call_at: '2026-12-01T12:00:00Z', closing_likelihood: 2.2 },
    { prospect_name: 'Middle', last_call_at: '2026-12-02T12:00:00Z', closing_likelihood: 5.3 },
  ];
  const state = { followupSort: { key: 'date', direction: 'desc' } };
  const sort = new Function('state', fnBody(html, 'followupSortState') + '\n' + fnBody(html, 'sortFollowups') + '\nreturn sortFollowups;')(state);
  assert.deepEqual(sort(records).map(function (record) { return record.prospect_name; }), ['Later', 'Middle', 'Earlier']);
  state.followupSort = { key: 'date', direction: 'asc' };
  assert.deepEqual(sort(records).map(function (record) { return record.prospect_name; }), ['Earlier', 'Middle', 'Later']);
  state.followupSort = { key: 'likelihood', direction: 'desc' };
  assert.deepEqual(sort(records).map(function (record) { return record.prospect_name; }), ['Later', 'Middle', 'Earlier']);
  state.followupSort = { key: 'likelihood', direction: 'asc' };
  assert.deepEqual(sort(records).map(function (record) { return record.prospect_name; }), ['Earlier', 'Middle', 'Later']);
});
