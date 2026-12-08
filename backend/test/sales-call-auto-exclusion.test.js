'use strict';

const test = require('node:test');
const assert = require('node:assert');

const autoExclusion = require('../lib/sales-call-auto-exclusion');

test('clear non-sales reason classes are automatically excluded', () => {
  ['recording_stub', 'no_prospect_internal_staff', 'reviewing_a_recorded_call', 'training_or_roleplay', 'no_sales_conversation'].forEach((reasonClass) => {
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

test('a saved no-sales-conversation finding automatically excludes the call even when an old verdict disagrees', () => {
  assert.deepStrictEqual(autoExclusion.fromAnalysis({
    sales_call_verdict: 'sales',
    sales_call_reason_class: 'prospect_logistics_only',
    stage_eligibility: { context: { sales_conversation: false } },
  }), {
    excluded: true,
    reason: 'classifier_no_sales_conversation',
  });

  assert.deepStrictEqual(autoExclusion.fromAnalysis({
    overall_summary: 'The prospect never joined, with no sales conversation taking place.',
  }), {
    excluded: true,
    reason: 'classifier_no_sales_conversation',
  });
});

test('a real sales conversation that simply does not close stays in sales data', () => {
  assert.deepStrictEqual(autoExclusion.fromAnalysis({
    sales_call_verdict: 'sales',
    sales_call_reason_class: 'prospect_pitch_or_price',
    overall_summary: 'The prospect discussed the offer and asked for two days to think it over.',
    stage_eligibility: { context: { sales_conversation: true } },
  }), {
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
  assert.strictEqual(autoExclusion.isSystemExclusion({ exclusion_reason: 'classifier_no_sales_conversation' }), true);
  assert.strictEqual(autoExclusion.isSystemExclusion({ exclusion_reason: 'classifier_prospect_logistics_only' }), false);
});
