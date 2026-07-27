import test from 'node:test';
import assert from 'node:assert/strict';
import { sentenceHint, evaluateSentenceAnswer } from '../lib/sentence-learning.js';

test('builds progressive whole-sentence hints while preserving punctuation', () => {
  const sentence = 'Practice makes progress.';
  assert.equal(sentenceHint(sentence), 'P_______ m____ p_______.');
  assert.equal(sentenceHint(sentence, 2), 'P______e m___s p______s.');
});

test('grades normalized sentence reconstruction with a forgiving threshold', () => {
  assert.deepEqual(evaluateSentenceAnswer(
    'Practice makes progress',
    'Practice makes progress.'
  ), { pass: true, ratio: 1 });

  const close = evaluateSentenceAnswer(
    'Practice make progress',
    'Practice makes progress.'
  );
  assert.equal(close.pass, true);
  assert.ok(close.ratio >= 0.85);

  assert.equal(
    evaluateSentenceAnswer('Practice', 'Practice makes progress.').pass,
    false
  );
});
