'use strict';

const test = require('node:test');
const assert = require('node:assert');

const autoExclusion = require('../lib/sales-call-auto-exclusion');

test('clear non-sales reason classes are automatically excluded', () => {
  ['recording_stub', 'no_prospect_internal_staff', 'reviewing_a_recorded_call', 'training_or_roleplay'].forEach((reasonClass) => {
    assert.deepStrictEqual(autoExclusion.fromVerdict({ verdict: 'not_sales', reason_class: reasonClass }), {
      excluded: true,
      reason: 'classifier_' + reasonClass,
    });
  });
});

test('logistics-only and uncertain verdicts stay in the manager review lane', () => {
  ['prospect_logistics_only', 'cannot_tell', null].forEach((reasonClass) => {
    assert.deepStrictEqual(autoExclusion.fromVerdict({ verdict: 'not_sales', reason_class: reasonClass }), {
      excluded: false,
      reason: null,
    });
  });
  assert.deepStrictEqual(autoExclusion.fromVerdict({ verdict: 'unsure', reason_class: 'recording_stub' }), {
    excluded: false,
    reason: null,
  });
});

test('a human decision always overrides an automatic exclusion', () => {
  assert.strictEqual(autoExclusion.canApply({ not_a_sales_call: null, not_sales_marked_by: null }), true);
  assert.strictEqual(autoExclusion.canApply({ not_a_sales_call: false, not_sales_marked_by: 'a-person' }), false);
  assert.strictEqual(autoExclusion.canApply({ not_a_sales_call: true, not_sales_marked_by: 'a-person' }), false);
  assert.strictEqual(autoExclusion.canApply({ not_a_sales_call: true, not_sales_marked_by: null }), false);
  assert.strictEqual(autoExclusion.isSystemExclusion({ exclusion_reason: 'classifier_recording_stub' }), true);
  assert.strictEqual(autoExclusion.isSystemExclusion({ exclusion_reason: 'classifier_prospect_logistics_only' }), false);
});
