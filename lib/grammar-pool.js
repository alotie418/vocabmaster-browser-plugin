// Pure helpers for a grammar point's exercise pool (the `exercises` JSON
// column on grammar_points). Entries are AI-generated exercises plus
// bookkeeping: { used, missed, missed_at, added_at }. Missed entries double
// as the 错题本, so the caps keep them longest.
const POOL_MAX = 12;
const MISSED_MAX = 6;

// Two entries are "the same exercise" when their identifying text matches —
// used to re-flag a repeat miss instead of storing a duplicate.
function sameExercise(a, b) {
  if (!a || !b || a.type !== b.type) return false;
  const key = { fill: 'question', correct: 'error_sentence', compose: 'prompt_cn' }[a.type];
  return !!key && !!a[key] && a[key] === b[key];
}

// Enforce the caps, evicting oldest non-missed entries first.
function trimPool(pool) {
  const missed = pool.filter(e => e && e.missed).slice(-MISSED_MAX);
  const rest = pool.filter(e => e && !e.missed).slice(-(POOL_MAX - missed.length));
  return [...missed, ...rest];
}

// Merge freshly generated exercises into the pool under the caps.
function capExercisePool(existing, incoming, nowIso = new Date().toISOString()) {
  const base = Array.isArray(existing) ? existing : [];
  const wrapped = (incoming || [])
    .filter(e => e && e.type && !base.some(b => sameExercise(b, e)))
    .map(e => ({ ...e, used: 0, missed: false, missed_at: null, added_at: nowIso }));
  return trimPool([...base, ...wrapped]);
}

// Record a wrong answer: the exercise joins (or is re-flagged in) the pool as 错题.
function attachMiss(existing, ex, nowIso = new Date().toISOString()) {
  const base = (Array.isArray(existing) ? existing : []).filter(e => !sameExercise(e, ex));
  const entry = { ...ex, used: ex.used || 0, missed: true, missed_at: nowIso, added_at: ex.added_at || nowIso };
  return trimPool([...base, entry]);
}

// Exercises never served and never missed — the review queue's fresh ammo.
function freshCount(pool) {
  return (Array.isArray(pool) ? pool : []).filter(e => e && !e.used && !e.missed).length;
}

export { capExercisePool, attachMiss, sameExercise, freshCount, POOL_MAX, MISSED_MAX };
