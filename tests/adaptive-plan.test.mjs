import test from 'node:test';
import assert from 'node:assert/strict';
import {
  retentionSnapshot, dueWithinDays, recommendNewLimit,
  newItemPriority, rankNewItems
} from '../lib/adaptive-plan.js';

const NOW = new Date('2026-07-27T12:00:00-07:00');

test('computes mature-card retention without counting first reviews', () => {
  const history = {
    '2026-07-26': { r: 10, n: 3, c: 6 },
    '2026-07-27': { r: 8, n: 2, c: 5 },
    '2026-06-01': { r: 99, n: 0, c: 99 }
  };
  assert.deepEqual(retentionSnapshot(history, 30, NOW), {
    reviews: 13,
    correct: 11,
    rate: 11 / 13
  });
});

test('reduces new material when retention is low', () => {
  const decision = recommendNewLimit({
    configuredRemaining: 20,
    availableNew: 100,
    dueReviews: 10,
    reviewCap: 100,
    futureDue: 70,
    history: {
      '2026-07-26': { r: 20, n: 0, c: 15 }
    }
  }, NOW);
  assert.equal(decision.limit, 5);
  assert.equal(decision.reasonCode, 'retention');
  assert.equal(decision.retentionRate, 0.75);
});

test('pauses new material when the review cap is already full', () => {
  const decision = recommendNewLimit({
    configuredRemaining: 10,
    availableNew: 100,
    dueReviews: 50,
    reviewCap: 50,
    futureDue: 20
  }, NOW);
  assert.equal(decision.limit, 0);
  assert.equal(decision.reasonCode, 'backlog');
});

test('uses future review headroom without exceeding the configured limit', () => {
  const decision = recommendNewLimit({
    configuredRemaining: 20,
    availableNew: 100,
    dueReviews: 5,
    reviewCap: 30,
    futureDue: 140,
    history: {
      '2026-07-26': { r: 20, n: 0, c: 19 }
    }
  }, NOW);
  assert.equal(decision.limit, 5);
  assert.equal(decision.reasonCode, 'future-load');
  assert.ok(decision.limit <= decision.configuredRemaining);
});

test('counts existing reviews due during the next seven days', () => {
  const words = [
    { last_reviewed: '2026-07-01', due_date: '2026-07-27T00:00:00.000Z' },
    { last_reviewed: '2026-07-01', due_date: '2026-08-02T00:00:00.000Z' },
    { last_reviewed: '2026-07-01', due_date: '2026-08-04T00:00:00.000Z' },
    { last_reviewed: null, due_date: '2026-07-28T00:00:00.000Z' }
  ];
  assert.equal(dueWithinDays(words, 7, NOW), 2);
});

test('prioritizes contextual high-frequency phrases but preserves age as a tiebreaker', () => {
  const plain = {
    id: 'plain',
    word: 'obscure',
    translation: '晦涩的',
    freq_rank: 9,
    created_at: '2026-07-27T00:00:00.000Z'
  };
  const phrase = {
    id: 'phrase',
    word: 'figure out',
    pos: 'phrasal verb',
    translation: '弄明白',
    freq_rank: 2,
    context: 'I finally figured it out.',
    examples: [{ en: 'Can you figure out the answer?' }],
    created_at: '2026-07-27T00:00:00.000Z'
  };
  assert.ok(newItemPriority(phrase, NOW) > newItemPriority(plain, NOW));
  assert.equal(rankNewItems([plain, phrase], NOW)[0].id, 'phrase');
});
