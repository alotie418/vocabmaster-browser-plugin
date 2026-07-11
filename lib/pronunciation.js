// Pronunciation scoring — compares a speech-recognition transcript to the target
// word/phrase. Pure and testable. Normalization is shared with the quiz's spelling check.
import { normalizeSpelling } from './quiz.js';

// Levenshtein edit distance between two strings.
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = new Array(n + 1);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

// Similarity ratio in [0, 1] after normalization (1 = identical).
function similarity(a, b) {
  const na = normalizeSpelling(a);
  const nb = normalizeSpelling(b);
  if (!na && !nb) return 1;
  const maxLen = Math.max(na.length, nb.length);
  if (!maxLen) return 0;
  return 1 - levenshtein(na, nb) / maxLen;
}

// Score a transcript against the target; forgiving threshold for lenient ASR/accents.
function scorePronunciation(transcript, target, threshold = 0.8) {
  const ratio = similarity(transcript, target);
  return { pass: ratio >= threshold, ratio, transcript: String(transcript || '') };
}

// Best of several recognition alternatives.
function bestScore(alternatives, target, threshold = 0.8) {
  let best = { pass: false, ratio: -1, transcript: '' };
  for (const t of (alternatives || [])) {
    const s = scorePronunciation(t, target, threshold);
    if (s.ratio > best.ratio) best = s;
  }
  return best.ratio < 0 ? scorePronunciation('', target, threshold) : best;
}

export { similarity, scorePronunciation, bestScore, levenshtein };
