'use strict';

// This is a grounded ranking, not a prediction model. It deliberately reads
// only facts Scout already saved: the recorded outcome, documented intent
// signals, and a mutually agreed next appointment when one is on record.
function closingLikelihood(input) {
  const outcome = input && input.outcome;
  if (outcome === 'closed') return 10;
  if (['lost', 'no_show', 'disqualified'].includes(outcome)) return 1;

  const buyingSignals = Math.max(0, Math.min(4, Number(input && input.buying_signal_count) || 0));
  const schedulingState = input && input.scheduling_state;
  let score = outcome === 'follow_up' ? 2.5 : 1.5;
  score += buyingSignals;
  if (schedulingState === 'booked') score += 3.5;
  else if (schedulingState === 'not_booked') score += 0.2;
  else if (schedulingState === 'declined' || schedulingState === 'no_contact_needed') score = 1;

  return Math.max(1, Math.min(9.9, Math.round(score * 10) / 10));
}

module.exports = { closingLikelihood };
