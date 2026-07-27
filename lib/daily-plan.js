// Pure planning helpers for the 今日 learning coach.
// The planner decides HOW to review each due item; rendering and persistence
// stay in practice.js. Keeping this module DOM-free makes the recommendation
// rules easy to test as the product evolves.

function hasSentence(word) {
  return !!(
    (Array.isArray(word?.examples) && word.examples.some(e => e && e.en))
    || word?.context
  );
}

// New words benefit from context. Cards that are mature enough but have never
// been produced need an active-recall step before they can reach 已掌握.
// Leeches also get spelling instead of another recognition-only flashcard.
function dailyModeForWord(word) {
  if (!word?.last_reviewed) return hasSentence(word) ? 'sentence' : 'flash';
  if ((Number(word.lapses) || 0) >= 4) return 'spell';
  if (!word.produced && ((Number(word.interval) || 0) >= 3 || (Number(word.reps) || 0) >= 2)) {
    // Alternate the two production channels across review stages so the daily
    // plan is varied without depending on randomness.
    return (Number(word.reps) || 0) % 2 === 0 ? 'spell' : 'pronounce';
  }
  return 'flash';
}

// Keep the flow varied without making it feel random: preserve the SRS order
// of vocab cards, then insert one grammar point after every four vocab items.
function buildDailyPlan(words = [], grammarPoints = []) {
  const vocab = words
    .filter(w => w && w.id && w.word)
    .map(w => ({ kind: 'vocab', mode: dailyModeForWord(w), word: w, attempts: 0 }));
  const grammar = grammarPoints
    .filter(p => p && p.id && p.point)
    .map(point => ({ kind: 'grammar', mode: 'grammar', point, attempts: 0 }));

  const tasks = [];
  let vi = 0;
  let gi = 0;
  while (vi < vocab.length || gi < grammar.length) {
    for (let n = 0; n < 4 && vi < vocab.length; n++) tasks.push(vocab[vi++]);
    if (gi < grammar.length) tasks.push(grammar[gi++]);
  }
  return tasks;
}

function summarizeDailyPlan(tasks = []) {
  const out = { flash: 0, sentence: 0, spell: 0, pronounce: 0, grammar: 0, total: tasks.length };
  for (const task of tasks) {
    if (task && task.mode in out) out[task.mode]++;
  }
  return out;
}

function estimateDailyMinutes(tasks = []) {
  const seconds = { flash: 24, sentence: 30, spell: 40, pronounce: 45, grammar: 60 };
  const total = tasks.reduce((sum, task) => sum + (seconds[task?.mode] || 30), 0);
  return total ? Math.max(1, Math.ceil(total / 60)) : 0;
}

export {
  hasSentence, dailyModeForWord, buildDailyPlan,
  summarizeDailyPlan, estimateDailyMinutes
};
