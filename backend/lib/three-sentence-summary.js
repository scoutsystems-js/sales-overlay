'use strict';

// Scout summaries should give the useful facts quickly. This helper is used at
// both write time and display time so newer summaries stay concise and older
// saved summaries do not overflow the Follow-Up Center or EOD report.
const MAX_SENTENCES = 3;

function sentenceSegments(text) {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    return Array.from(new Intl.Segmenter('en', { granularity: 'sentence' }).segment(text), function (segment) {
      return segment.segment;
    });
  }
  return text.match(/[^.!?]+(?:[.!?]+(?=\s|$)|$)/g) || [text];
}

function atMostThreeSentences(value) {
  if (typeof value !== 'string') return value;
  const text = value.trim().replace(/\s+/g, ' ');
  if (!text) return '';
  return sentenceSegments(text).slice(0, MAX_SENTENCES).join('').trim();
}

module.exports = { MAX_SENTENCES, atMostThreeSentences };
