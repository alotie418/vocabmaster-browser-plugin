import test from 'node:test';
import assert from 'node:assert/strict';
import {
  dailyModeForWord, buildDailyPlan, summarizeDailyPlan, estimateDailyMinutes
} from '../lib/daily-plan.js';

test('chooses a learning modality from the card state', () => {
  const words = [
    { word: 'alpha', last_reviewed: null, examples: [{ en: 'Alpha test.' }] },
    { word: 'beta', last_reviewed: null },
    { word: 'gamma', last_reviewed: '2026-01-01', interval: 3, reps: 2, produced: 0 },
    { word: 'delta', last_reviewed: '2026-01-01', interval: 6, reps: 3, produced: 0 },
    { word: 'epsilon', last_reviewed: '2026-01-01', interval: 1, reps: 1, produced: 1, lapses: 5 },
    { word: 'zeta', last_reviewed: '2026-01-01', interval: 1, reps: 1, produced: 0 }
  ];

  assert.deepEqual(
    words.map(dailyModeForWord),
    ['sentence', 'flash', 'spell', 'pronounce', 'spell', 'flash']
  );
});

test('keeps vocab order and inserts grammar after each four vocab items', () => {
  const words = Array.from({ length: 6 }, (_, i) => ({
    id: `w${i}`,
    word: `word${i}`,
    last_reviewed: '2026-01-01',
    produced: 1
  }));
  const grammar = [
    { id: 'g1', point: '现在完成时' },
    { id: 'g2', point: '宾语从句' }
  ];
  const plan = buildDailyPlan(words, grammar);

  assert.equal(plan.length, 8);
  assert.equal(plan[4].point.id, 'g1');
  assert.equal(plan[7].point.id, 'g2');
  assert.deepEqual(
    plan.filter(task => task.kind === 'vocab').map(task => task.word.id),
    words.map(word => word.id)
  );
});

test('summarizes tasks and returns a bounded time estimate', () => {
  const tasks = [
    { mode: 'sentence' },
    { mode: 'flash' },
    { mode: 'spell' },
    { mode: 'pronounce' },
    { mode: 'grammar' }
  ];
  assert.deepEqual(summarizeDailyPlan(tasks), {
    flash: 1,
    sentence: 1,
    spell: 1,
    pronounce: 1,
    grammar: 1,
    total: 5
  });
  assert.equal(estimateDailyMinutes([]), 0);
  assert.equal(estimateDailyMinutes(tasks), 4);
});
