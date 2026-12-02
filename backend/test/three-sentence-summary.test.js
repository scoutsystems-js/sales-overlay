const test = require('node:test');
const assert = require('node:assert');
const { atMostThreeSentences } = require('../lib/three-sentence-summary');

test('summary text never exceeds three sentences', () => {
  assert.strictEqual(atMostThreeSentences('One. Two. Three. Four.'), 'One. Two. Three.');
  assert.strictEqual(atMostThreeSentences('The score is 5.3. Second fact. Third fact. Fourth fact.'), 'The score is 5.3. Second fact. Third fact.');
});

test('summary text retains an unfinished final sentence when it is within the limit', () => {
  assert.strictEqual(atMostThreeSentences('One. Two without punctuation'), 'One. Two without punctuation');
});
