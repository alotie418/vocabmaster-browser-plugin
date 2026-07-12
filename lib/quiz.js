// Active-recall quiz question generation & answer checking (pure, testable).
// Modes: 'cn2en' (看中文选英文), 'en2cn' (看英文选中文), 'spell' (听音拼写),
//        'cloze' (例句填空), 'dict' (听写整句).

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Up to `n` distractor strings for `field`, distinct from the answer and each other.
// Prefers same-part-of-speech words, then tops up from the whole pool so a shortage
// of distinct same-POS values still yields a full set of options.
function pickDistractors(word, pool, field, n) {
  const answer = word[field];
  const eligible = (list) => list
    .filter(w => w.id !== word.id && w[field] && w[field] !== answer);
  const out = [];
  const seen = new Set([answer]);
  const addFrom = (list) => {
    for (const w of shuffle(list)) {
      if (out.length >= n) break;
      if (!seen.has(w[field])) { seen.add(w[field]); out.push(w[field]); }
    }
  };
  addFrom(eligible(pool.filter(w => w.pos && w.pos === word.pos))); // same POS first
  if (out.length < n) addFrom(eligible(pool));                      // top up from all
  return out;
}

// Build one multiple-choice question. mode: 'cn2en' | 'en2cn'.
// Returns { mode, word, promptText, options:[{text,correct}], answer }.
function buildChoiceQuestion(word, pool, mode) {
  const answerField = mode === 'cn2en' ? 'word' : 'translation';
  const promptField = mode === 'cn2en' ? 'translation' : 'word';
  const distractors = pickDistractors(word, pool, answerField, 3);
  const options = shuffle([
    { text: word[answerField], correct: true },
    ...distractors.map(d => ({ text: d, correct: false }))
  ]);
  return { mode, word, promptText: word[promptField] || '', options, answer: word[answerField] };
}

// Blank out whole-word occurrences of `word` in a sentence ('____').
// Returns null when the word doesn't appear (inflected forms) — the word is
// then simply not cloze-able.
function clozeSentence(sentence, word) {
  const w = (word || '').trim();
  if (!w || !sentence) return null;
  let re;
  try {
    re = new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi');
  } catch {
    return null;
  }
  if (!re.test(sentence)) return null;
  re.lastIndex = 0;
  return sentence.replace(re, '____');
}

// Fill-in-the-blank from the word's first example sentence.
// Same shape as buildChoiceQuestion so the answer flow is shared.
function buildClozeQuestion(word, pool) {
  const ex = (Array.isArray(word.examples) ? word.examples : [])[0] || {};
  const distractors = pickDistractors(word, pool, 'word', 3);
  const options = shuffle([
    { text: word.word, correct: true },
    ...distractors.map(d => ({ text: d, correct: false }))
  ]);
  return {
    mode: 'cloze', word,
    promptText: clozeSentence(ex.en, word.word) || '',
    promptZh: ex.zh || '',
    options, answer: word.word
  };
}

function normalizeSpelling(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9'\- ]/g, '')
    .replace(/\s+/g, ' ');
}

function checkSpelling(input, word) {
  const target = word.word || '';
  return !!normalizeSpelling(input) && normalizeSpelling(input) === normalizeSpelling(target);
}

// Which words can be quizzed in a given mode (need the relevant fields present).
function quizzable(words, mode) {
  if (mode === 'spell') return words.filter(w => w.word);
  if (mode === 'dict') {
    return words.filter(w => w.word && Array.isArray(w.examples) && w.examples[0]?.en);
  }
  if (mode === 'cloze') {
    return words.filter(w => w.word && Array.isArray(w.examples)
      && w.examples[0]?.en && clozeSentence(w.examples[0].en, w.word));
  }
  const answerField = mode === 'cn2en' ? 'word' : 'translation';
  const promptField = mode === 'cn2en' ? 'translation' : 'word';
  return words.filter(w => w[answerField] && w[promptField]);
}

export {
  buildChoiceQuestion, buildClozeQuestion, clozeSentence,
  normalizeSpelling, checkSpelling, quizzable, shuffle
};
