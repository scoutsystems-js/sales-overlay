'use strict';

/*
 * Scout can automatically remove only the non-sales calls whose reason classes
 * are structurally clear from the recording. Logistics-only conversations stay
 * out because a prospect can still be in an active sales conversation.
 */
const CLEAR_NON_SALES_CLASSES = new Set([
  'recording_stub',
  'no_prospect_internal_staff',
  'reviewing_a_recorded_call',
  'training_or_roleplay',
  'no_sales_conversation',
]);

const NO_SALES_CONVERSATION = /\bno sales conversation(?:\s+(?:took place|taking place|occurred))?\b/i;

function fromVerdict(verdict) {
  const value = verdict || {};
  const reasonClass = typeof value.reason_class === 'string' ? value.reason_class : null;
  if (value.verdict === 'not_sales' && CLEAR_NON_SALES_CLASSES.has(reasonClass)) {
    return { excluded: true, reason: 'classifier_' + reasonClass };
  }
  return { excluded: false, reason: null };
}

/*
 * The normal grader already records whether a sales conversation occurred in
 * its validated stage assessment. Older analyses predate that field, so their
 * own saved conclusion supplies the backwards-compatible signal. A call that
 * merely did not close has neither signal and remains in sales data.
 */
function fromAnalysis(analysis) {
  var value = analysis || {};
  var context = value.stage_eligibility && value.stage_eligibility.context;
  if (context && context.sales_conversation === false) {
    return { excluded: true, reason: 'classifier_no_sales_conversation' };
  }
  if (NO_SALES_CONVERSATION.test(String(value.overall_summary || ''))
      || NO_SALES_CONVERSATION.test(String(value.sales_call_reason || ''))) {
    return { excluded: true, reason: 'classifier_no_sales_conversation' };
  }
  return fromVerdict({ verdict: value.sales_call_verdict, reason_class: value.sales_call_reason_class });
}

function canApply(call) {
  return !!call && !call.not_sales_marked_by && call.not_a_sales_call !== true;
}

function isSystemExclusion(call) {
  const reason = call && call.exclusion_reason;
  if (typeof reason !== 'string' || reason.indexOf('classifier_') !== 0) return false;
  return fromVerdict({ verdict: 'not_sales', reason_class: reason.slice('classifier_'.length) }).excluded;
}

module.exports = { CLEAR_NON_SALES_CLASSES, fromVerdict, fromAnalysis, canApply, isSystemExclusion };
