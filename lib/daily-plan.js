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

function isPhrase(word) {
  const text = String(word?.word || '').trim();
  const pos = String(word?.pos || '').toLowerCase();
  return text.split(/\s+/).filter(Boolean).length > 1
    || ['phrase', 'phrasal verb', 'idiom', 'collocation'].some(kind => pos.includes(kind));
}

function learningSentence(word) {
  const ex = Array.isArray(word?.examples)
    ? word.examples.find(item => item && item.en)
    : null;
  return {
    en: ex?.en || word?.context || '',
    zh: ex?.zh || ''
  };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Blank the complete learning unit. Multi-word expressions stay together
// instead of degrading into a series of unrelated word blanks.
function clozeLearningSentence(word) {
  const sentence = learningSentence(word).en;
  const target = String(word?.word || '').trim();
  if (!sentence || !target) return '';
  let re;
  try {
    re = new RegExp(`\\b${escapeRegExp(target)}\\b`, 'gi');
  } catch {
    return '';
  }
  if (!re.test(sentence)) return '';
  re.lastIndex = 0;
  const blank = isPhrase(word)
    ? target.split(/\s+/).map(() => '_____').join(' ')
    : '_____';
  return sentence.replace(re, blank);
}

function recallHint(value, level = 1) {
  const words = String(value || '').trim().split(/\s+/).filter(Boolean);
  return words.map(part => {
    const chars = [...part];
    if (chars.length <= 1) return chars[0] || '';
    if (level <= 1) return `${chars[0]}${'_'.repeat(Math.max(2, chars.length - 1))}`;
    if (chars.length <= 3) return `${chars[0]}${'_'.repeat(chars.length - 1)}`;
    return `${chars[0]}${'_'.repeat(chars.length - 2)}${chars[chars.length - 1]}`;
  }).join(' ');
}

// New words benefit from context. Cards that are mature enough but have never
// been produced need an active-recall step before they can reach 已掌握.
// Leeches also get spelling instead of another recognition-only flashcard.
function dailyModeForWord(word) {
  if (!word?.last_reviewed) return hasSentence(word) ? 'sentence' : 'recall';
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
function buildDailyPlan(words = [], grammarPoints = [], sentenceSkills = []) {
  const vocab = words
    .filter(w => w && w.id && w.word)
    .map(w => {
      const mode = dailyModeForWord(w);
      return {
        kind: 'vocab',
        mode,
        word: w,
        attempts: 0,
        hints: 0,
        isNew: !w.last_reviewed,
        stage: mode === 'sentence' ? 'predict' : 'recall'
      };
    });
  const grammar = grammarPoints
    .filter(p => p && p.id && p.point)
    .map(point => ({ kind: 'grammar', mode: 'grammar', point, attempts: 0 }));
  const sentenceTasks = sentenceSkills
    .filter(item => item && item.id && item.text
      && ['reconstruct', 'dictation'].includes(item.skill))
    .map(sentence => ({
      kind: 'sentence',
      mode: sentence.skill === 'dictation' ? 'sentence-dictation' : 'sentence-reconstruct',
      sentence,
      attempts: 0,
      hints: 0,
      isNew: !sentence.last_reviewed
    }));
  // Reconstruct all due sentences before their dictation cards. For a batch of
  // newly saved sentences this naturally spaces two skills of the same content.
  const sentences = [
    ...sentenceTasks.filter(task => task.sentence.skill === 'reconstruct'),
    ...sentenceTasks.filter(task => task.sentence.skill === 'dictation')
  ];

  // Alternate sentence skills and grammar points in the non-vocab lane so a
  // long queue of either kind cannot starve the other.
  const extras = [];
  let si = 0;
  let gi = 0;
  while (si < sentences.length || gi < grammar.length) {
    if (si < sentences.length) extras.push(sentences[si++]);
    if (gi < grammar.length) extras.push(grammar[gi++]);
  }

  const tasks = [];
  let vi = 0;
  let ei = 0;
  while (vi < vocab.length || ei < extras.length) {
    for (let n = 0; n < 4 && vi < vocab.length; n++) tasks.push(vocab[vi++]);
    if (ei < extras.length) tasks.push(extras[ei++]);
  }
  return tasks;
}

function summarizeDailyPlan(tasks = []) {
  const out = {
    flash: 0, sentence: 0, recall: 0, spell: 0, pronounce: 0, grammar: 0,
    'sentence-reconstruct': 0, 'sentence-dictation': 0,
    total: tasks.length
  };
  for (const task of tasks) {
    if (task && task.mode in out) out[task.mode]++;
  }
  return out;
}

function estimateDailyMinutes(tasks = []) {
  const seconds = {
    flash: 24, sentence: 55, recall: 35, spell: 40, pronounce: 45, grammar: 60,
    'sentence-reconstruct': 70, 'sentence-dictation': 75
  };
  const total = tasks.reduce((sum, task) => sum + (seconds[task?.mode] || 30), 0);
  return total ? Math.max(1, Math.ceil(total / 60)) : 0;
}

function buildReinforcementTask(task) {
  if (!task?.word) return null;
  return {
    kind: 'vocab',
    mode: 'recall',
    word: task.word,
    attempts: 0,
    hints: 0,
    isNew: false,
    reinforcement: true,
    stage: 'recall',
    sourceMode: task.mode
  };
}

export {
  hasSentence, isPhrase, learningSentence, clozeLearningSentence, recallHint,
  dailyModeForWord, buildDailyPlan, buildReinforcementTask,
  summarizeDailyPlan, estimateDailyMinutes
};
