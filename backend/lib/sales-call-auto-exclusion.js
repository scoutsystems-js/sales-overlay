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
]);

function fromVerdict(verdict) {
  const value = verdict || {};
  const reasonClass = typeof value.reason_class === 'string' ? value.reason_class : null;
  if (value.verdict === 'not_sales' && CLEAR_NON_SALES_CLASSES.has(reasonClass)) {
    return { excluded: true, reason: 'classifier_' + reasonClass };
  }
  return { excluded: false, reason: null };
}

function canApply(call) {
  return !!call && !call.not_sales_marked_by && call.not_a_sales_call !== true;
}

function isSystemExclusion(call) {
  const reason = call && call.exclusion_reason;
  if (typeof reason !== 'string' || reason.indexOf('classifier_') !== 0) return false;
  return fromVerdict({ verdict: 'not_sales', reason_class: reason.slice('classifier_'.length) }).excluded;
}

module.exports = { CLEAR_NON_SALES_CLASSES, fromVerdict, canApply, isSystemExclusion };
