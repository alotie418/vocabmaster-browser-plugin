import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isPhrase, clozeLearningSentence, recallHint,
  dailyModeForWord, buildDailyPlan, buildReinforcementTask,
  summarizeDailyPlan, estimateDailyMinutes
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
    ['sentence', 'recall', 'spell', 'pronounce', 'spell', 'flash']
  );
});

test('treats phrases as one learning unit and blanks the complete chunk', () => {
  const phrase = {
    word: 'take into account',
    pos: 'phrase',
    examples: [{ en: 'We must take into account the cost.', zh: '我们必须考虑成本。' }]
  };
  assert.equal(isPhrase(phrase), true);
  assert.equal(
    clozeLearningSentence(phrase),
    'We must _____ _____ _____ the cost.'
  );
  assert.equal(recallHint(phrase.word), 't___ i___ a______');
  assert.equal(recallHint(phrase.word, 2), 't__e i__o a_____t');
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
    recall: 0,
    spell: 1,
    pronounce: 1,
    grammar: 1,
    'sentence-reconstruct': 0,
    'sentence-dictation': 0,
    total: 5
  });
  assert.equal(estimateDailyMinutes([]), 0);
  assert.equal(estimateDailyMinutes(tasks), 4);
});

test('builds an unscheduled delayed recall for a newly learned item', () => {
  const word = { id: 'w1', word: 'figure out' };
  const task = { kind: 'vocab', mode: 'sentence', word };
  const reinforcement = buildReinforcementTask(task);

  assert.deepEqual(reinforcement, {
    kind: 'vocab',
    mode: 'recall',
    word,
    attempts: 0,
    hints: 0,
    isNew: false,
    reinforcement: true,
    stage: 'recall',
    sourceMode: 'sentence'
  });
});

test('keeps sentence skills independent and alternates them with grammar', () => {
  const words = Array.from({ length: 4 }, (_, i) => ({
    id: `w${i}`,
    word: `word${i}`,
    last_reviewed: '2026-01-01',
    produced: 1
  }));
  const sentences = [
    { id: 's1', text: 'Practice makes progress.', skill: 'reconstruct' },
    { id: 's1', text: 'Practice makes progress.', skill: 'dictation' }
  ];
  const grammar = [{ id: 'g1', point: '现在完成时' }];
  const plan = buildDailyPlan(words, grammar, sentences);

  assert.equal(plan[4].mode, 'sentence-reconstruct');
  assert.equal(plan[5].mode, 'grammar');
  assert.equal(plan[6].mode, 'sentence-dictation');
  assert.notEqual(plan[4].sentence.skill, plan[6].sentence.skill);
});
