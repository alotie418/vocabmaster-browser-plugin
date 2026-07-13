// Spaced repetition — SM-2 (Anki 4-button variant), day-granular.
// Pure functions, no DOM: usable in the extension pages and unit-testable.
//
// A card's SRS state lives on the vocab row: interval (days), ease, reps,
// lapses, due_date (ISO), last_reviewed (ISO). Grades: again / hard / good / easy.

const MIN_EASE = 1.3;

function clampEase(e) {
  return Math.max(MIN_EASE, e);
}

// Due at the START of the target local day, so a card scheduled "+1 day" is
// available any time the next day — not exactly 24h later (day-granular, not rolling).
function dueAfterDays(iso, days) {
  const d = new Date(iso);
  d.setDate(d.getDate() + days);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

// Apply one grade to the scheduling state; returns { interval, ease, reps, lapses }.
// Does not touch dates — see computeNextReview.
function step(grade, state = {}) {
  let interval = Number(state.interval) || 0;
  let ease = Number(state.ease) || 2.5;
  let reps = Number(state.reps) || 0;
  let lapses = Number(state.lapses) || 0;

  switch (grade) {
    case 'again':
      reps = 0;
      lapses += 1;
      ease = clampEase(ease - 0.2);
      interval = 0; // relearn today
      break;
    case 'hard':
      ease = clampEase(ease - 0.15);
      interval = reps === 0 ? 1 : Math.max(1, Math.round(interval * 1.2));
      reps += 1;
      break;
    case 'good':
      interval = reps === 0 ? 1 : reps === 1 ? 6 : Math.max(1, Math.round(interval * ease));
      reps += 1;
      break;
    case 'easy':
      ease = ease + 0.15;
      interval = reps === 0 ? 4 : Math.max(1, Math.round(interval * ease * 1.3));
      reps += 1;
      break;
    default:
      throw new Error(`unknown grade: ${grade}`);
  }
  return { interval, ease, reps, lapses };
}

// Derived mastery for the library badge / existing filters (0 不会 / 1 学习中 / 2 已掌握).
// "已掌握" requires BOTH a long interval AND at least one verified production
// (spelling / dictation / pronunciation) — recognition alone (multiple-choice)
// can't prove you'll recall the word unprompted, so it caps at 学习中.
function masteryFor(interval, produced) {
  if (interval === 0) return 0;
  if (interval < 7) return 1;
  return produced ? 2 : 1;
}

// Full next state to persist, including due_date and last_reviewed.
// opts.produced (this review was a correct production attempt) latches the
// word's produced flag on — never off.
function computeNextReview(grade, state = {}, nowIso, opts = {}) {
  const now = nowIso || new Date().toISOString();
  const s = step(grade, state);
  // interval 0 (relearn) → due right now, stays in today's queue
  const due_date = s.interval === 0 ? now : dueAfterDays(now, s.interval);
  const produced = state.produced || opts.produced ? 1 : 0;
  return { ...s, due_date, last_reviewed: now, produced, mastery: masteryFor(s.interval, produced) };
}

// Short human label of when a grade would push the card to — for the buttons.
function intervalPreview(grade, state = {}) {
  const { interval } = step(grade, state);
  if (interval === 0) return '很快';
  if (interval === 1) return '1天';
  if (interval < 30) return `${interval}天`;
  if (interval < 365) return `${Math.round(interval / 30)}个月`;
  return `${(interval / 365).toFixed(1)}年`;
}

export { computeNextReview, intervalPreview, masteryFor };
