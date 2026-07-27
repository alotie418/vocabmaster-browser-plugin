import { isPhrase } from './daily-plan.js';

const DAY_MS = 86400000;

function dateKey(value = new Date()) {
  const d = value instanceof Date ? value : new Date(value);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function retentionSnapshot(history = {}, days = 30, now = new Date()) {
  const end = dateKey(now);
  const startDate = new Date(now);
  startDate.setDate(startDate.getDate() - Math.max(0, days - 1));
  const start = dateKey(startDate);
  let reviews = 0;
  let correct = 0;
  for (const [day, row] of Object.entries(history || {})) {
    if (day < start || day > end) continue;
    const mature = Math.max(0, (Number(row?.r) || 0) - (Number(row?.n) || 0));
    reviews += mature;
    correct += Math.min(mature, Math.max(0, Number(row?.c) || 0));
  }
  return {
    reviews,
    correct,
    rate: reviews ? correct / reviews : null
  };
}

function dueWithinDays(words = [], days = 7, now = new Date()) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = start.getTime() + Math.max(1, days) * DAY_MS;
  return words.filter(word => {
    if (!word?.last_reviewed || !word?.due_date) return false;
    const due = new Date(word.due_date).getTime();
    return Number.isFinite(due) && due < end;
  }).length;
}

function recommendNewLimit({
  configuredRemaining = 0,
  availableNew = configuredRemaining,
  dueReviews = 0,
  reviewCap = null,
  history = {},
  futureDue = 0
} = {}, now = new Date()) {
  const configured = Math.max(0, Number(configuredRemaining) || 0);
  const available = Math.max(0, Number(availableNew) || 0);
  let limit = Math.min(configured, available);
  const retention = retentionSnapshot(history, 30, now);
  const finiteReviewCap = Number.isFinite(Number(reviewCap)) && Number(reviewCap) > 0
    ? Number(reviewCap)
    : null;
  const futureDaily = Math.ceil(Math.max(0, Number(futureDue) || 0) / 7);
  let reasonCode = 'balanced';

  if (limit === 0) {
    reasonCode = available === 0 ? 'empty' : 'quota';
  } else if (finiteReviewCap) {
    const pressure = Math.max(Number(dueReviews) || 0, futureDaily);
    // Reserve roughly two future review slots for each new item introduced.
    const capacity = Math.max(0, Math.floor((finiteReviewCap - pressure) / 2));
    if (capacity < limit) {
      limit = capacity;
      reasonCode = (Number(dueReviews) || 0) >= finiteReviewCap ? 'backlog' : 'future-load';
    }
  }

  // Require a meaningful sample before adapting to retention. A low rate cuts
  // new material, while a healthy/high rate never exceeds the user's hard cap.
  if (limit > 0 && retention.reviews >= 10 && retention.rate < 0.85) {
    const factor = retention.rate <= 0.75 ? 0.25 : 0.5;
    limit = Math.max(1, Math.floor(limit * factor));
    reasonCode = 'retention';
  }

  const pct = retention.rate == null ? null : Math.round(retention.rate * 100);
  const reasons = {
    empty: '词库中暂时没有可加入计划的新内容',
    quota: '今天的新内容额度已经用完',
    backlog: '待复习已达到每日容量，今天优先巩固旧内容',
    'future-load': `未来 7 天已有 ${futureDue} 项到期，已减少今天的新内容`,
    retention: `近 30 天无提示保持率约 ${pct}%，先降低新内容并加强巩固`,
    balanced: retention.reviews < 10
      ? '先按设置额度学习，积累更多记录后自动调整'
      : `近期保持率约 ${pct}%，复习负担处于可控范围`
  };

  return {
    limit,
    configuredRemaining: configured,
    availableNew: available,
    dueReviews: Math.max(0, Number(dueReviews) || 0),
    reviewCap: finiteReviewCap,
    futureDue: Math.max(0, Number(futureDue) || 0),
    futureDaily,
    retentionRate: retention.rate,
    retentionReviews: retention.reviews,
    reasonCode,
    reason: reasons[reasonCode]
  };
}

function newItemPriority(word, now = new Date()) {
  let score = 0;
  const examples = Array.isArray(word?.examples) ? word.examples.filter(item => item?.en) : [];
  if (word?.context) score += 4;
  if (examples.length) score += Math.min(3, examples.length + 1);
  if (isPhrase(word)) score += 3;

  const frequency = Number(word?.freq_rank);
  if (Number.isFinite(frequency)) {
    if (frequency <= 3) score += 3;
    else if (frequency <= 6) score += 2;
    else if (frequency <= 8) score += 1;
  }
  if (word?.translation) score += 1;
  if (word?.meaning_en) score += 0.5;
  if (Array.isArray(word?.tags) && word.tags.length) score += 1;

  const created = new Date(word?.created_at || now).getTime();
  if (Number.isFinite(created)) {
    const ageDays = Math.max(0, (new Date(now).getTime() - created) / DAY_MS);
    score += Math.min(3, ageDays / 30);
  }
  return score;
}

function rankNewItems(words = [], now = new Date()) {
  return [...words].sort((a, b) => {
    const scoreDiff = newItemPriority(b, now) - newItemPriority(a, now);
    if (Math.abs(scoreDiff) > 0.0001) return scoreDiff;
    const aCreated = new Date(a?.created_at || 0).getTime() || 0;
    const bCreated = new Date(b?.created_at || 0).getTime() || 0;
    return aCreated - bCreated;
  });
}

export {
  retentionSnapshot, dueWithinDays, recommendNewLimit,
  newItemPriority, rankNewItems
};
