'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { closingLikelihood } = require('../lib/followup-likelihood');

test('closing likelihood is grounded in a saved outcome', function () {
  assert.equal(closingLikelihood({ outcome: 'closed' }), 10);
  assert.equal(closingLikelihood({ outcome: 'lost' }), 1);
});

test('a booked follow-up with documented buying signals ranks above an unscheduled weak follow-up', function () {
  const weak = closingLikelihood({ outcome: 'follow_up', buying_signal_count: 0, scheduling_state: 'not_booked' });
  const strong = closingLikelihood({ outcome: 'follow_up', buying_signal_count: 3, scheduling_state: 'booked' });
  assert.equal(weak, 2.7);
  assert.equal(strong, 9);
  assert.ok(strong > weak);
});

test('likelihood never exceeds the 1–10 display range', function () {
  assert.equal(closingLikelihood({ outcome: 'follow_up', buying_signal_count: 99, scheduling_state: 'booked' }), 9.9);
});
