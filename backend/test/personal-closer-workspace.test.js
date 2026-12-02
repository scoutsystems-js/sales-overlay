'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { hasPersonalCloserWorkspace } = require('../lib/personal-closer-workspace');

function clientFor(rows) {
  const query = {
    select() { return this; },
    eq() { return this; },
    not() { return this; },
    is() { return this; },
    limit() { return Promise.resolve({ data: rows, error: null }); },
  };
  return { from() { return query; } };
}

test('personal closer workspace exists only when the signed-in account has a real call', async function () {
  assert.equal(await hasPersonalCloserWorkspace(clientFor([{ id: 'call-1' }]), 'user-1'), true);
  assert.equal(await hasPersonalCloserWorkspace(clientFor([]), 'user-1'), false);
});
