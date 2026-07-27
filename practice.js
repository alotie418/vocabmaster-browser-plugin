import {
  escapeHtml, highlightWord, renderWordList, refreshTagOptions,
  applyFlashcardMode, createFlashcardSession, createSentenceSession, fetchDueSession, celebrate,
  createGrammarSession, renderGrammarCardHtml, bindGrammarCard, createGrammarCapture,
  fetchDueGrammarSession, fetchDueSentenceSession
} from './lib/ui-shared.js';
import { GRAMMAR_TOPICS, topicName } from './lib/grammar-topics.js';
import { capExercisePool } from './lib/grammar-pool.js';
import { computeNextReview, masteryFor } from './lib/srs.js';
import { buildChoiceQuestion, buildClozeQuestion, checkSpelling, quizzable } from './lib/quiz.js';
import { bestScore, similarity } from './lib/pronunciation.js';
import { sentenceHint, evaluateSentenceAnswer } from './lib/sentence-learning.js';
import { getConfig } from './lib/storage.js';
import {
  isPhrase, learningSentence, clozeLearningSentence, recallHint,
  buildDailyPlan, buildReinforcementTask, summarizeDailyPlan, estimateDailyMinutes
} from './lib/daily-plan.js';

// ============================================================
// Tab Switching
// ============================================================
document.querySelectorAll('.tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    tab.classList.add('active');
    document.getElementById(`tab-${tab.dataset.tab}`).classList.add('active');

    stopPronRec(); // leaving a tab shouldn't leave the mic listening
    stopDailyPronRec();
    if (tab.dataset.tab === 'today') {
      if (dailyCoach.active) renderDailyCoach();
      else renderToday();
    }
    if (tab.dataset.tab === 'library') { loadWordLibrary(); ensureTagOptions(); }
    if (tab.dataset.tab === 'flashcard') { updateDueCount(); ensureTagOptions(); }
    if (tab.dataset.tab === 'sentence') { updateSentenceDueCount(); ensureTagOptions(); }
    if (tab.dataset.tab === 'quiz') ensureTagOptions();
    if (tab.dataset.tab === 'pronounce') ensureTagOptions();
    if (tab.dataset.tab === 'reading') {
      refreshReadingHistoryOptions();
      refreshSentenceLibrary();
    }
    if (tab.dataset.tab === 'grammar') refreshGrammarHub();
    if (tab.dataset.tab === 'stats') renderStats();
  });
});

// local YYYY-MM-DD, same format the service worker uses for dailyStats/reviewHistory
function localDateStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Populate all tag <select>s from a full word set
let tagOptionsLoaded = false;
function refreshAllTagOptions(words) {
  tagOptionsLoaded = true;
  refreshTagOptions(document.getElementById('library-filter-tag'), words);
  refreshTagOptions(document.getElementById('flashcard-tag'), words);
  refreshTagOptions(document.getElementById('quiz-tag'), words);
  refreshTagOptions(document.getElementById('pronounce-tag'), words);
  refreshTagOptions(document.getElementById('sentence-tag'), words);
}
async function ensureTagOptions() {
  if (tagOptionsLoaded) return;
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_WORDS', options: { limit: 5000 } });
    if (resp.ok) refreshAllTagOptions(resp.data);
  } catch {}
}
// After an edit/delete, reload and rebuild the tag dropdowns from an unfiltered set
async function afterLibraryChange() {
  tagOptionsLoaded = false;
  await loadWordLibrary();
  ensureTagOptions();
}

// Persist each review's schedule and surface it to the daily counter/streak.
// isNew (first-ever grade) consumes one unit of today's new-word quota.
// produced: this was a correct PRODUCTION attempt (spell/dict/pronounce) — it
// latches the word's produced flag so "已掌握" can require real recall, not just
// recognition. Recognition-type reviews pass produced=false.
function persistReview(word, grade, produced = false) {
  const wasNew = !word.last_reviewed;
  const fields = computeNextReview(grade, word, undefined, { produced });
  Object.assign(word, fields);
  // correct drives the retention metric (quiz/pron use good=对 / again=错)
  chrome.runtime.sendMessage({ type: 'UPDATE_REVIEW', id: word.id, fields, isNew: wasNew, correct: grade !== 'again' }).catch(() => {});
}

// ============================================================
// 今日 (dashboard home)
// ============================================================
const dailyCoach = {
  active: false,
  finished: false,
  tasks: [],
  index: 0,
  startedAt: 0,
  reviewed: 0,
  correct: 0,
  learningChecks: 0,
  independentRecalls: 0,
  hintsUsed: 0,
  responseMs: 0,
  capacityDecision: null,
  planSummary: null,
  busy: false
};
const dailyGrammarSession = { reset() {}, record() {} };
let dailyPronRec = null;
let dailyTelemetryWrite = Promise.resolve();

function recordDailyTelemetry(event) {
  const safeEvent = {
    itemId: event.itemId || null,
    kind: event.kind || 'vocab',
    mode: event.mode || '',
    reinforcement: !!event.reinforcement,
    correct: !!event.correct,
    independent: !!event.independent,
    grade: event.grade || '',
    responseMs: Math.max(0, Math.round(event.responseMs || 0)),
    hints: Math.max(0, Number(event.hints) || 0),
    at: new Date().toISOString()
  };
  dailyTelemetryWrite = dailyTelemetryWrite
    .then(async () => {
      const stored = await chrome.storage.local.get({ dailyLearningTelemetry: [] });
      const history = Array.isArray(stored.dailyLearningTelemetry)
        ? stored.dailyLearningTelemetry
        : [];
      history.push(safeEvent);
      await chrome.storage.local.set({ dailyLearningTelemetry: history.slice(-500) });
    })
    .catch(() => {});
}

function startDailyPrompt(task) {
  task.promptStartedAt = Date.now();
}

function dailyResponseMs(task) {
  // Cap long tab-away pauses so they do not dominate the learning-speed metric.
  return task.promptStartedAt
    ? Math.min(10 * 60 * 1000, Math.max(0, Date.now() - task.promptStartedAt))
    : 0;
}

async function renderToday() {
  const el = document.getElementById('today-area');
  el.innerHTML = '<div class="loading">加载中</div>';
  try {
    const [daily, counts, cfg, hist] = await Promise.all([
      chrome.runtime.sendMessage({ type: 'GET_DAILY_STATS' }),
      chrome.runtime.sendMessage({ type: 'GET_DUE_COUNTS' }),
      getConfig(),
      chrome.runtime.sendMessage({ type: 'GET_REVIEW_HISTORY' })
    ]);
    if (!counts?.ok) throw new Error(counts?.error || '请先在扩展设置中完成配置');
    const s = daily?.ok ? daily : { todayCount: 0, todayNew: 0, streak: 0 };
    const newLimit = parseInt(cfg.dailyNewLimit);
    const newLabel = Number.isFinite(newLimit) && newLimit > 0
      ? `${s.todayNew || 0}/${newLimit}` : `${s.todayNew || 0}`;

    // last-7-days mini strip
    const history = hist?.ok ? hist.history : {};
    const days = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = localDateStr(d);
      const r = history[key]?.r || 0;
      days.push(`<i class="hm-cell hm-${heatLevel(r)}" title="${key}：${r} 次复习"></i>`);
    }

    const vocabTotal = counts.reviews + counts.news; // the flashcard session's workload
    const grammarDue = counts.grammarDue || 0;
    const sentenceDue = counts.sentenceDue || 0;
    const taskTotal = vocabTotal + grammarDue + sentenceDue;
    const estimatedMinutes = taskTotal
      ? Math.max(1, Math.ceil((vocabTotal * 40 + grammarDue * 60 + sentenceDue * 72) / 60))
      : 0;
    el.innerHTML = `
      <div class="today-greeting">${s.streak > 0 ? `🔥 已连续打卡 ${s.streak} 天` : '👋 开始今天的学习吧'}</div>
      <div class="stats-grid cols-6">
        <div class="stat-tile"><div class="stat-num">${counts.reviews}</div><div class="stat-label">待复习</div></div>
        <div class="stat-tile"><div class="stat-num">${counts.news}</div><div class="stat-label">可学新词</div></div>
        <div class="stat-tile"><div class="stat-num">${sentenceDue}</div><div class="stat-label">句子待复习</div></div>
        <div class="stat-tile"><div class="stat-num">${grammarDue}</div><div class="stat-label">语法待复习</div></div>
        <div class="stat-tile"><div class="stat-num">${s.todayCount || 0}</div><div class="stat-label">今日已复习</div></div>
        <div class="stat-tile"><div class="stat-num">${newLabel}</div><div class="stat-label">新词进度</div></div>
      </div>
      <div class="daily-coach-hero">
        <div>
          <div class="daily-coach-kicker">今日学习计划</div>
          <div class="daily-coach-title">${taskTotal
            ? `${taskTotal} 项 · 约 ${estimatedMinutes} 分钟`
            : '今天的计划已经完成'}</div>
          <div class="daily-coach-desc">${taskTotal
            ? '先猜、再学、再主动回忆；新内容会在同一轮稍后复测。'
            : '可以继续自由练习，或者明天再回来。'}</div>
        </div>
        <button id="btn-today-coach" class="btn-primary"${taskTotal ? '' : ' disabled'}>
          ${taskTotal ? '开始今天的学习 →' : '今日已完成 ✓'}
        </button>
      </div>
      <details class="today-free-practice">
        <summary>自由选择练习</summary>
        <div class="today-actions">
          <button id="btn-today-review" class="btn-secondary">📖 闪卡${vocabTotal ? `（${vocabTotal}）` : ''}</button>
          <button id="btn-today-sentence" class="btn-secondary">📚 句子记词</button>
          ${grammarDue > 0 ? `<button id="btn-today-grammar" class="btn-secondary">📝 语法复习（${grammarDue}）</button>` : ''}
          <button id="btn-today-quiz" class="btn-secondary">✏️ 测验</button>
          <button id="btn-today-pron" class="btn-secondary">🎤 发音练习</button>
        </div>
      </details>
      <div class="today-week"><span class="today-week-label">近 7 天</span>${days.join('')}</div>
      <div id="compose-challenge"></div>`;

    document.getElementById('btn-today-coach').addEventListener('click', startDailyCoach);
    document.getElementById('btn-today-review').addEventListener('click', () => {
      document.querySelector('.tab[data-tab="flashcard"]').click();
      document.getElementById('flashcard-mode').value = 'due';
      startPractice();
    });
    document.getElementById('btn-today-sentence').addEventListener('click', () => {
      document.querySelector('.tab[data-tab="sentence"]').click();
      document.getElementById('sentence-mode').value = 'due';
      startSentence();
    });
    document.getElementById('btn-today-grammar')?.addEventListener('click', () => {
      document.querySelector('.tab[data-tab="grammar"]').click();
      startGrammarReview();
    });
    document.getElementById('btn-today-quiz').addEventListener('click', () => {
      document.querySelector('.tab[data-tab="quiz"]').click();
    });
    document.getElementById('btn-today-pron').addEventListener('click', () => {
      document.querySelector('.tab[data-tab="pronounce"]').click();
    });
    renderComposeChallenge();
  } catch (e) {
    el.innerHTML = `<div class="empty-state">${escapeHtml(e.message)}</div>`;
  }
}

async function startDailyCoach() {
  const btn = document.getElementById('btn-today-coach');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '正在生成计划…';
  }
  try {
    const [vocab, grammar, sentences] = await Promise.all([
      fetchDueSession({ adaptive: true }),
      fetchDueGrammarSession().catch(() => ({ points: [] })),
      fetchDueSentenceSession().catch(() => ({ skills: [] }))
    ]);
    const tasks = buildDailyPlan(vocab.cards, grammar.points, sentences.skills);
    if (tasks.length === 0) {
      if (vocab.adaptive?.availableNew > 0 && vocab.adaptive.limit === 0) {
        renderDailyCapacityPause(vocab.adaptive);
        return;
      }
      await renderToday();
      return;
    }
    Object.assign(dailyCoach, {
      active: true,
      finished: false,
      tasks,
      index: 0,
      startedAt: Date.now(),
      reviewed: 0,
      correct: 0,
      learningChecks: 0,
      independentRecalls: 0,
      hintsUsed: 0,
      responseMs: 0,
      capacityDecision: vocab.adaptive || null,
      planSummary: summarizeDailyPlan(tasks),
      busy: false
    });
    renderDailyCoach();
  } catch (e) {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '重新生成今日计划';
    }
    const old = document.getElementById('daily-plan-error');
    old?.remove();
    btn?.insertAdjacentHTML(
      'afterend',
      `<div id="daily-plan-error" class="daily-sync-error">生成失败：${escapeHtml(e.message)}</div>`
    );
  }
}

function renderDailyCapacityPause(decision) {
  const el = document.getElementById('today-area');
  el.innerHTML = `
    <div class="daily-complete daily-capacity-pause">
      <div class="daily-complete-icon">🧠</div>
      <h2>今天先巩固，不增加新内容</h2>
      <p>${escapeHtml(decision.reason)}</p>
      <div class="daily-complete-note">
        这是系统根据复习负担做出的临时调整，不会修改你在设置中的每日上限。
      </div>
      <button id="btn-capacity-home" class="btn-primary">返回今日首页</button>
      <button id="btn-capacity-stats" class="btn-secondary">查看学习数据</button>
    </div>`;
  document.getElementById('btn-capacity-home').addEventListener('click', renderToday);
  document.getElementById('btn-capacity-stats').addEventListener('click', () => {
    document.querySelector('.tab[data-tab="stats"]').click();
  });
}

function dailyModeLabel(mode) {
  return {
    flash: '闪卡回忆',
    sentence: '语境学习',
    recall: '主动回忆',
    'sentence-reconstruct': '整句重构',
    'sentence-dictation': '整句听写',
    spell: '主动拼写',
    pronounce: '发音输出',
    grammar: '语法复习'
  }[mode] || '学习任务';
}

function renderDailyCoach() {
  if (!dailyCoach.active) return;
  if (dailyCoach.finished) {
    renderDailyCoachSummary();
    return;
  }
  const task = dailyCoach.tasks[dailyCoach.index];
  if (!task) {
    finishDailyCoach();
    return;
  }

  const el = document.getElementById('today-area');
  const total = dailyCoach.tasks.length;
  const progress = Math.round(dailyCoach.index / total * 100);
  const remainingMinutes = estimateDailyMinutes(dailyCoach.tasks.slice(dailyCoach.index));
  const summary = dailyCoach.planSummary || summarizeDailyPlan(dailyCoach.tasks);
  el.innerHTML = `
    <div class="daily-coach-shell">
      <div class="daily-coach-head">
        <div>
          <div class="daily-coach-kicker">今日学习教练</div>
          <div class="daily-coach-progress-label">
            第 ${dailyCoach.index + 1} / ${total} 项 · ${dailyModeLabel(task.mode)}
            <span>约剩 ${remainingMinutes} 分钟</span>
          </div>
        </div>
        <button id="btn-exit-daily-coach" class="btn-secondary btn-sm">退出计划</button>
      </div>
      <div class="daily-progress-track"><i style="width:${progress}%"></i></div>
      <div class="daily-plan-chips">
        ${summary.sentence ? `<span>📚 句子 ${summary.sentence}</span>` : ''}
        ${summary.recall ? `<span>✍️ 回忆 ${summary.recall}</span>` : ''}
        ${summary['sentence-reconstruct'] ? `<span>🧩 句子重构 ${summary['sentence-reconstruct']}</span>` : ''}
        ${summary['sentence-dictation'] ? `<span>🎧 整句听写 ${summary['sentence-dictation']}</span>` : ''}
        ${summary.flash ? `<span>🧠 闪卡 ${summary.flash}</span>` : ''}
        ${summary.spell ? `<span>⌨️ 拼写 ${summary.spell}</span>` : ''}
        ${summary.pronounce ? `<span>🎤 发音 ${summary.pronounce}</span>` : ''}
        ${summary.grammar ? `<span>📝 语法 ${summary.grammar}</span>` : ''}
      </div>
      ${dailyCoach.capacityDecision ? `
        <div class="daily-capacity-note">
          <strong>自适应新内容：${dailyCoach.capacityDecision.limit} 项</strong>
          <span>${escapeHtml(dailyCoach.capacityDecision.reason)}</span>
        </div>` : ''}
      <div id="daily-task-mount" class="daily-task-mount"></div>
      <div id="daily-sync-status" class="daily-sync-status" aria-live="polite"></div>
    </div>`;
  document.getElementById('btn-exit-daily-coach').addEventListener('click', exitDailyCoach);

  const mount = document.getElementById('daily-task-mount');
  if (task.completed) {
    dailyCoach.busy = true;
    showDailyTaskResult(task.resultHtml || '<div class="daily-answer good">✓ 进度已保存</div>');
    setDailySyncStatus('已同步', 'saved');
    return;
  }
  if (task.kind === 'grammar') renderDailyGrammarTask(task, mount);
  else if (task.kind === 'sentence') renderDailySentenceSkillTask(task, mount);
  else if (task.mode === 'sentence') renderDailySentenceTask(task, mount);
  else if (task.mode === 'recall') renderDailyRecallTask(task, mount);
  else if (task.mode === 'spell') renderDailySpellTask(task, mount);
  else if (task.mode === 'pronounce') renderDailyPronounceTask(task, mount);
  else renderDailyFlashTask(task, mount);
}

function renderDailySentenceTask(task, mount) {
  const word = task.word;
  const { en: sentence, zh } = learningSentence(word);
  const unitLabel = isPhrase(word) ? '短语' : '单词';

  if (task.stage === 'recall') {
    renderDailyRecallTask(task, mount);
    return;
  }

  if (task.stage === 'encode') {
    mount.innerHTML = `
      <div class="daily-task-card daily-sentence-task">
        <div class="daily-learning-steps" aria-label="学习步骤">
          <span class="done">1 语境</span><span class="active">2 编码</span><span>3 回忆</span>
        </div>
        <div class="daily-task-eyebrow">核对含义，只看一次，然后主动回忆</div>
        <div class="daily-sentence-en">${highlightWord(sentence, word.word)}</div>
        ${zh ? `<div class="daily-sentence-zh">${escapeHtml(zh)}</div>` : ''}
        <div class="daily-word-line">
          <button class="daily-speak" title="朗读${unitLabel}">🔊</button>
          <strong>${escapeHtml(word.word)}</strong>
          <span>${escapeHtml(word.phonetic || '')}</span>
        </div>
        <div class="daily-translation">${escapeHtml(word.translation || '')}</div>
        ${word.mnemonic ? `<div class="daily-memory-note">💡 ${escapeHtml(word.mnemonic)}</div>` : ''}
        <button id="btn-daily-start-recall" class="btn-primary daily-reveal">
          隐藏答案，开始回忆 →
        </button>
      </div>`;
    mount.querySelector('.daily-speak').addEventListener('click', () => speak(word.word));
    mount.querySelector('#btn-daily-start-recall').addEventListener('click', () => {
      task.stage = 'recall';
      task.hints = 0;
      startDailyPrompt(task);
      renderDailyRecallTask(task, mount);
    });
    speak(word.word);
    return;
  }

  mount.innerHTML = `
    <div class="daily-task-card daily-sentence-task">
      <div class="daily-learning-steps" aria-label="学习步骤">
        <span class="active">1 语境</span><span>2 编码</span><span>3 回忆</span>
      </div>
      <div class="daily-task-eyebrow">先根据语境猜一猜这个${unitLabel}的意思</div>
      <div class="daily-sentence-en">${highlightWord(sentence, word.word)}</div>
      <div class="daily-predict-note">先在心里说出中文含义，答案暂时不会显示。</div>
      <button id="btn-daily-reveal-meaning" class="btn-primary daily-reveal">
        我猜好了，查看含义
      </button>
    </div>`;
  mount.querySelector('#btn-daily-reveal-meaning').addEventListener('click', () => {
    task.stage = 'encode';
    renderDailySentenceTask(task, mount);
  });
}

function renderDailyRecallTask(task, mount) {
  const word = task.word;
  const { en: sentence, zh } = learningSentence(word);
  const cloze = clozeLearningSentence(word);
  const phrase = isPhrase(word);
  const unitLabel = phrase ? '完整短语' : '单词';
  if (!task.promptStartedAt) startDailyPrompt(task);

  mount.innerHTML = `
    <div class="daily-task-card daily-recall-task">
      ${(task.mode === 'sentence' || task.sourceMode === 'sentence') && !task.reinforcement ? `
        <div class="daily-learning-steps" aria-label="学习步骤">
          <span class="done">1 语境</span><span class="done">2 编码</span><span class="active">3 回忆</span>
        </div>` : ''}
      <div class="daily-task-eyebrow">${task.reinforcement
        ? `延迟复测：不看答案，再回忆一次${unitLabel}`
        : `主动回忆：输入${unitLabel}`}</div>
      ${cloze
        ? `<div class="daily-recall-context">${escapeHtml(cloze)}</div>`
        : `<div class="daily-recall-cue">${escapeHtml(word.translation || '回忆刚刚学习的内容')}</div>`}
      ${zh ? `<div class="daily-sentence-zh">${escapeHtml(zh)}</div>` : ''}
      ${phrase ? '<div class="daily-chunk-badge">短语需要整块输入</div>' : ''}
      <div id="daily-recall-hint" class="daily-recall-hint" aria-live="polite"></div>
      <div class="daily-spell-row">
        <input id="daily-recall-input" autocomplete="off" autocapitalize="off"
          spellcheck="false" placeholder="${phrase ? '输入完整短语' : '输入英文单词'}">
        <button id="btn-daily-recall-submit" class="btn-primary">提交</button>
      </div>
      <div class="daily-recall-actions">
        <button id="btn-daily-recall-hint" class="btn-secondary btn-sm">给我提示</button>
        <button id="btn-daily-recall-giveup" class="btn-secondary btn-sm">不会，查看答案</button>
      </div>
    </div>`;

  const input = mount.querySelector('#daily-recall-input');
  mount.querySelector('#btn-daily-recall-submit')
    .addEventListener('click', () => submitDailyRecall(task));
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') submitDailyRecall(task);
  });
  mount.querySelector('#btn-daily-recall-hint').addEventListener('click', e => {
    task.hints = Math.min(2, (task.hints || 0) + 1);
    mount.querySelector('#daily-recall-hint').textContent =
      `提示：${recallHint(word.word, task.hints)}`;
    e.currentTarget.textContent = task.hints >= 2 ? '提示已全部显示' : '再给一点提示';
    e.currentTarget.disabled = task.hints >= 2;
    input.focus();
  });
  mount.querySelector('#btn-daily-recall-giveup')
    .addEventListener('click', () => submitDailyRecall(task, true));
  input.focus();
}

function submitDailyRecall(task, giveUp = false) {
  if (dailyCoach.busy) return;
  const input = document.getElementById('daily-recall-input');
  const answer = giveUp ? '' : input?.value.trim();
  if (!giveUp && !answer) return;
  const correct = !giveUp && checkSpelling(answer, task.word);
  const hints = task.hints || 0;
  const responseMs = dailyResponseMs(task);
  const independent = correct && hints === 0;
  const { en: sentence } = learningSentence(task.word);
  const answerContext = sentence
    ? `<div class="daily-answer-context">${highlightWord(sentence, task.word.word)}</div>`
    : '';
  const feedback = correct
    ? `<div class="daily-answer good">✓ ${independent ? '独立回忆正确' : '借助提示答对了'}：<strong>${escapeHtml(task.word.word)}</strong></div>${answerContext}`
    : `<div class="daily-answer bad">正确答案：<strong>${escapeHtml(task.word.word)}</strong></div>${answerContext}`;
  const meta = { activeRecall: true, independent, responseMs, hints };

  if (task.reinforcement && correct) {
    completeDailyReinforcement(task, feedback, meta);
    return;
  }
  const grade = correct ? (hints ? 'hard' : 'good') : 'again';
  gradeDailyVocab(task, grade, independent, feedback, meta);
}

function renderDailyFlashTask(task, mount) {
  const word = task.word;
  mount.innerHTML = `
    <div class="daily-task-card daily-flash-task">
      <div class="daily-task-eyebrow">先回忆含义，再查看答案</div>
      <div class="daily-flash-word">${escapeHtml(word.word)}</div>
      <div class="daily-flash-phon">${escapeHtml(word.phonetic || '')}</div>
      <button class="daily-speak btn-secondary btn-sm">🔊 发音</button>
      <button id="btn-daily-reveal" class="btn-primary daily-reveal">显示答案</button>
      <div id="daily-flash-answer" class="daily-flash-answer hidden">
        <div class="daily-translation">${escapeHtml(word.translation || '')}</div>
        ${word.meaning_en ? `<div class="daily-meaning">${escapeHtml(word.meaning_en)}</div>` : ''}
        <div class="daily-grade-row">
          <button class="btn-grade btn-again" data-grade="again">忘了</button>
          <button class="btn-grade btn-hard" data-grade="hard">困难</button>
          <button class="btn-grade btn-good" data-grade="good">记得</button>
          <button class="btn-grade btn-easy" data-grade="easy">很熟</button>
        </div>
      </div>
    </div>`;
  mount.querySelector('.daily-speak').addEventListener('click', () => speak(word.word));
  mount.querySelector('#btn-daily-reveal').addEventListener('click', (e) => {
    e.currentTarget.classList.add('hidden');
    mount.querySelector('#daily-flash-answer').classList.remove('hidden');
  });
  mount.querySelectorAll('[data-grade]').forEach(btn => {
    btn.addEventListener('click', () => gradeDailyVocab(task, btn.dataset.grade, false));
  });
}

function renderDailySpellTask(task, mount) {
  const word = task.word;
  if (!task.promptStartedAt) startDailyPrompt(task);
  mount.innerHTML = `
    <div class="daily-task-card daily-spell-task">
      <div class="daily-task-eyebrow">${(word.lapses || 0) >= 4 ? '顽固词强化：听音后主动拼写' : '完成一次主动输出，向“已掌握”迈进'}</div>
      <button id="btn-daily-spell-play" class="daily-listen-btn">🔊 播放发音</button>
      <div class="daily-spell-hint">${escapeHtml(word.translation || '')}</div>
      <div class="daily-spell-row">
        <input id="daily-spell-input" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="输入听到的单词">
        <button id="btn-daily-spell-submit" class="btn-primary">提交</button>
      </div>
    </div>`;
  const play = () => speak(word.word);
  document.getElementById('btn-daily-spell-play').addEventListener('click', play);
  document.getElementById('btn-daily-spell-submit').addEventListener('click', () => submitDailySpelling(task));
  document.getElementById('daily-spell-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitDailySpelling(task);
  });
  play();
  document.getElementById('daily-spell-input').focus();
}

function submitDailySpelling(task) {
  if (dailyCoach.busy) return;
  const input = document.getElementById('daily-spell-input');
  const answer = input?.value.trim();
  if (!answer) return;
  const correct = checkSpelling(answer, task.word);
  const responseMs = dailyResponseMs(task);
  input.disabled = true;
  const feedback = correct
    ? `<div class="daily-answer good">✓ 正确：${escapeHtml(task.word.word)}</div>`
    : `<div class="daily-answer bad">✗ 正确答案：<strong>${escapeHtml(task.word.word)}</strong></div>`;
  gradeDailyVocab(task, correct ? 'good' : 'again', correct, feedback, {
    activeRecall: true,
    independent: correct,
    responseMs,
    hints: 0
  });
}

function renderDailyPronounceTask(task, mount) {
  const word = task.word;
  stopDailyPronRec();
  mount.innerHTML = `
    <div class="daily-task-card daily-pronounce-task">
      <div class="daily-task-eyebrow">朗读这个词，完成一次主动输出</div>
      <div class="daily-flash-word">${escapeHtml(word.word)}</div>
      <div class="daily-flash-phon">${escapeHtml(word.phonetic || '')}</div>
      <button id="btn-daily-pron-play" class="daily-listen-btn">🔊 听标准发音</button>
      <div class="daily-pron-actions">
        ${SpeechRec ? '<button id="btn-daily-pron-record" class="btn-primary">🎤 开始朗读</button>' : ''}
        <button id="btn-daily-pron-yes" class="btn-secondary">我读对了</button>
        <button id="btn-daily-pron-no" class="btn-secondary">还不会</button>
      </div>
      <div id="daily-pron-feedback" class="daily-pron-feedback" aria-live="polite"></div>
    </div>`;
  document.getElementById('btn-daily-pron-play').addEventListener('click', () => speak(word.word));
  document.getElementById('btn-daily-pron-yes').addEventListener('click', () => {
    gradeDailyVocab(task, 'good', true, '<div class="daily-answer good">✓ 已记录本次发音输出</div>');
  });
  document.getElementById('btn-daily-pron-no').addEventListener('click', () => {
    gradeDailyVocab(task, 'again', false, '<div class="daily-answer bad">已记下，稍后会再练一次。</div>');
  });
  document.getElementById('btn-daily-pron-record')
    ?.addEventListener('click', () => recordDailyPronunciation(task));
  speak(word.word);
}

function recordDailyPronunciation(task) {
  if (!SpeechRec || dailyCoach.busy) return;
  stopDailyPronRec();
  const btn = document.getElementById('btn-daily-pron-record');
  const feedback = document.getElementById('daily-pron-feedback');
  const rec = new SpeechRec();
  dailyPronRec = rec;
  rec.lang = 'en-US';
  rec.interimResults = false;
  rec.maxAlternatives = 3;
  btn.disabled = true;
  btn.textContent = '🎤 聆听中…';
  feedback.textContent = '请清楚地朗读上面的单词';
  rec.onresult = (e) => {
    if (dailyPronRec !== rec) return;
    dailyPronRec = null;
    const alternatives = [...e.results[0]].map(r => r.transcript);
    const result = bestScore(alternatives, task.word.word);
    const pct = Math.round(result.ratio * 100);
    if (result.pass) {
      feedback.textContent = `识别为“${result.transcript}”，相似度 ${pct}%`;
      gradeDailyVocab(
        task,
        'good',
        true,
        `<div class="daily-answer good">✓ 发音通过（相似度 ${pct}%）</div>`
      );
    } else {
      btn.disabled = false;
      btn.textContent = '🎤 再试一次';
      feedback.textContent = `识别为“${result.transcript || '未识别'}”，相似度 ${pct}%。可以重试或自行评分。`;
    }
  };
  rec.onerror = (e) => {
    if (dailyPronRec !== rec || e.error === 'aborted') return;
    dailyPronRec = null;
    btn.disabled = false;
    btn.textContent = '🎤 重试';
    feedback.textContent = e.error === 'not-allowed'
      ? '麦克风权限被拒绝，可以使用下方的自行评分。'
      : '没有识别成功，可以重试或使用下方的自行评分。';
  };
  rec.onend = () => {
    if (dailyPronRec !== rec) return;
    dailyPronRec = null;
    btn.disabled = false;
    btn.textContent = '🎤 重试';
    if (!feedback.textContent) feedback.textContent = '没有听到声音，可以重试或自行评分。';
  };
  try {
    rec.start();
  } catch {
    dailyPronRec = null;
    btn.disabled = false;
    btn.textContent = '🎤 重试';
  }
}

function stopDailyPronRec() {
  if (!dailyPronRec) return;
  const rec = dailyPronRec;
  dailyPronRec = null;
  try { rec.abort(); } catch {}
}

function recordDailyActiveRecall(task, grade, meta = {}) {
  if (!meta.activeRecall) return;
  const correct = grade !== 'again';
  dailyCoach.learningChecks++;
  if (meta.independent) dailyCoach.independentRecalls++;
  dailyCoach.hintsUsed += Math.max(0, Number(meta.hints) || 0);
  dailyCoach.responseMs += Math.max(0, Number(meta.responseMs) || 0);
  recordDailyTelemetry({
    itemId: task.word?.id || task.sentence?.id,
    kind: task.kind,
    mode: task.mode,
    reinforcement: task.reinforcement,
    correct,
    independent: meta.independent,
    grade,
    responseMs: meta.responseMs,
    hints: meta.hints
  });
}

function queueDailyTask(task, gap = 4) {
  const insertAt = Math.min(dailyCoach.index + gap, dailyCoach.tasks.length);
  dailyCoach.tasks.splice(insertAt, 0, task);
  dailyCoach.planSummary = summarizeDailyPlan(dailyCoach.tasks);
}

function queueDailyReinforcement(task, gap = 4) {
  const reinforcement = buildReinforcementTask(task);
  if (!reinforcement) return;
  reinforcement.attempts = task.reinforcement ? (task.attempts || 0) + 1 : 0;
  queueDailyTask(reinforcement, gap);
}

function completeDailyReinforcement(task, feedbackHtml, meta) {
  if (dailyCoach.busy || task !== dailyCoach.tasks[dailyCoach.index]) return;
  dailyCoach.busy = true;
  recordDailyActiveRecall(task, meta.independent ? 'good' : 'hard', meta);
  if (!meta.independent && (task.attempts || 0) < 1) {
    queueDailyReinforcement(task, 4);
    feedbackHtml += '<div class="daily-reinforce-note">这次使用了提示，稍后还会再做一次无提示回忆。</div>';
  }
  task.completed = true;
  task.resultHtml = feedbackHtml;
  showDailyTaskResult(feedbackHtml);
  setDailySyncStatus('复测完成 · 不重复推进长期复习间隔', 'saved');
}

async function gradeDailyVocab(task, grade, produced, feedbackHtml = '', meta = {}) {
  if (dailyCoach.busy || task !== dailyCoach.tasks[dailyCoach.index]) return;
  dailyCoach.busy = true;
  setDailySyncStatus('正在保存学习进度…', 'saving');
  document.querySelectorAll('#daily-task-mount button, #daily-task-mount input')
    .forEach(el => { el.disabled = true; });

  const word = task.word;
  const wasNew = !word.last_reviewed;
  const fields = computeNextReview(grade, word, undefined, { produced });
  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'UPDATE_REVIEW',
      id: word.id,
      fields,
      isNew: wasNew,
      correct: grade !== 'again'
    });
    if (!resp?.ok) throw new Error(resp?.error || '保存失败');
    Object.assign(word, fields);
    dailyCoach.reviewed++;
    if (grade !== 'again') dailyCoach.correct++;
    recordDailyActiveRecall(task, grade, meta);
    if (grade === 'again') {
      const retry = buildReinforcementTask(task);
      if (retry) {
        retry.reinforcement = false;
        retry.attempts = (task.attempts || 0) + 1;
        queueDailyTask(retry, 4);
      }
    } else if (wasNew && !task.reinforcement && !task.reinforcementScheduled) {
      task.reinforcementScheduled = true;
      queueDailyReinforcement(task, 4);
    }
    task.completed = true;
    task.resultHtml = feedbackHtml || (grade === 'again'
      ? '<div class="daily-answer bad">已记下，稍后会再复习一次。</div>'
      : '<div class="daily-answer good">✓ 学习进度已保存</div>');
    showDailyTaskResult(task.resultHtml);
    setDailySyncStatus('已同步', 'saved');
  } catch (e) {
    dailyCoach.busy = false;
    setDailySyncStatus(`保存失败：${e.message}`, 'error');
    const status = document.getElementById('daily-sync-status');
    const retry = document.createElement('button');
    retry.className = 'btn-primary btn-sm';
    retry.textContent = '重试保存';
    retry.addEventListener('click', () => gradeDailyVocab(task, grade, produced, feedbackHtml, meta));
    status?.appendChild(retry);
  }
}

function showDailyTaskResult(html) {
  const mount = document.getElementById('daily-task-mount');
  if (!mount) return;
  mount.insertAdjacentHTML(
    'beforeend',
    `<div class="daily-result">${html}<button id="btn-daily-next" class="btn-primary">继续 →</button></div>`
  );
  document.getElementById('btn-daily-next').addEventListener('click', advanceDailyCoach);
}

function renderDailySentenceSkillTask(task, mount) {
  const item = task.sentence;
  const dictation = item.skill === 'dictation';
  if (!task.promptStartedAt) startDailyPrompt(task);
  mount.innerHTML = `
    <div class="daily-task-card daily-whole-sentence-task">
      <div class="daily-task-eyebrow">${task.reinforcement
        ? `延迟复测 · ${dictation ? '整句听写' : '整句重构'}`
        : dictation ? '听完整句子，然后准确写下来' : '根据中文，重构完整英文句子'}</div>
      ${dictation
        ? `<button id="btn-daily-sentence-play" class="daily-listen-btn">🔊 播放整句</button>`
        : `<div class="daily-sentence-cue">${escapeHtml(item.translation || '写出收藏的英文句子')}</div>`}
      ${dictation && item.translation
        ? `<div class="daily-sentence-zh">${escapeHtml(item.translation)}</div>` : ''}
      <div id="daily-sentence-hint" class="daily-sentence-hint" aria-live="polite"></div>
      <textarea id="daily-sentence-input" rows="3" autocomplete="off"
        autocapitalize="off" spellcheck="false" placeholder="输入完整英文句子"></textarea>
      <div class="daily-sentence-submit">
        <button id="btn-daily-sentence-submit" class="btn-primary">提交句子</button>
      </div>
      <div class="daily-recall-actions">
        <button id="btn-daily-sentence-hint" class="btn-secondary btn-sm">显示首字母提示</button>
        <button id="btn-daily-sentence-giveup" class="btn-secondary btn-sm">不会，查看答案</button>
      </div>
    </div>`;
  const input = mount.querySelector('#daily-sentence-input');
  mount.querySelector('#btn-daily-sentence-play')
    ?.addEventListener('click', () => speak(item.text));
  mount.querySelector('#btn-daily-sentence-submit')
    .addEventListener('click', () => submitDailySentence(task));
  input.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') submitDailySentence(task);
  });
  mount.querySelector('#btn-daily-sentence-hint').addEventListener('click', e => {
    task.hints = Math.min(2, (task.hints || 0) + 1);
    mount.querySelector('#daily-sentence-hint').textContent =
      sentenceHint(item.text, task.hints);
    e.currentTarget.textContent = task.hints >= 2 ? '提示已全部显示' : '再显示一点';
    e.currentTarget.disabled = task.hints >= 2;
    input.focus();
  });
  mount.querySelector('#btn-daily-sentence-giveup')
    .addEventListener('click', () => submitDailySentence(task, true));
  if (dictation) speak(item.text);
  input.focus();
}

function submitDailySentence(task, giveUp = false) {
  if (dailyCoach.busy) return;
  const input = document.getElementById('daily-sentence-input');
  const answer = giveUp ? '' : input?.value.trim();
  if (!giveUp && !answer) return;
  const result = giveUp
    ? { pass: false, ratio: 0 }
    : evaluateSentenceAnswer(answer, task.sentence.text);
  const hints = task.hints || 0;
  const independent = result.pass && hints === 0;
  const responseMs = dailyResponseMs(task);
  const pct = Math.round(result.ratio * 100);
  const feedback = result.pass
    ? `<div class="daily-answer good">✓ ${independent ? '独立完成' : '借助提示完成'} · 相似度 ${pct}%</div>
       <div class="daily-sentence-answer">${escapeHtml(task.sentence.text)}</div>`
    : `<div class="daily-answer bad">正确句子：</div>
       <div class="daily-sentence-answer">${escapeHtml(task.sentence.text)}</div>`;
  const meta = { activeRecall: true, independent, responseMs, hints };
  if (task.reinforcement && result.pass) {
    completeDailySentenceReinforcement(task, feedback, meta);
    return;
  }
  const grade = result.pass ? (hints ? 'hard' : 'good') : 'again';
  gradeDailySentence(task, grade, feedback, meta);
}

function queueDailySentenceTask(task, { gap = 4, reinforcement = false } = {}) {
  queueDailyTask({
    kind: 'sentence',
    mode: task.mode,
    sentence: task.sentence,
    attempts: (task.attempts || 0) + 1,
    hints: 0,
    isNew: false,
    reinforcement
  }, gap);
}

async function completeDailySentenceReinforcement(task, feedbackHtml, meta) {
  if (dailyCoach.busy || task !== dailyCoach.tasks[dailyCoach.index]) return;
  dailyCoach.busy = true;
  setDailySyncStatus('正在保存句子复测结果…', 'saving');
  try {
    if (meta.independent && !task.sentence.produced) {
      const fields = {
        produced: 1,
        mastery: masteryFor(task.sentence.interval || 0, 1)
      };
      const resp = await chrome.runtime.sendMessage({
        type: 'UPDATE_SENTENCE_SKILL',
        id: task.sentence.id,
        skill: task.sentence.skill,
        fields
      });
      if (!resp?.ok) throw new Error(resp?.error || '保存失败');
      Object.assign(task.sentence, fields);
    }
    recordDailyActiveRecall(task, meta.independent ? 'good' : 'hard', meta);
    if (!meta.independent && (task.attempts || 0) < 2) {
      queueDailySentenceTask(task, { reinforcement: true });
      feedbackHtml += '<div class="daily-reinforce-note">使用了提示，稍后再进行一次无提示句子回忆。</div>';
    }
    task.completed = true;
    task.resultHtml = feedbackHtml;
    showDailyTaskResult(feedbackHtml);
    setDailySyncStatus('句子复测完成 · 两项技能独立调度', 'saved');
  } catch (e) {
    dailyCoach.busy = false;
    setDailySyncStatus(`保存失败：${e.message}`, 'error');
    const status = document.getElementById('daily-sync-status');
    const retry = document.createElement('button');
    retry.className = 'btn-primary btn-sm';
    retry.textContent = '重试保存';
    retry.addEventListener('click', () => completeDailySentenceReinforcement(task, feedbackHtml, meta));
    status?.appendChild(retry);
  }
}

async function gradeDailySentence(task, grade, feedbackHtml, meta = {}) {
  if (dailyCoach.busy || task !== dailyCoach.tasks[dailyCoach.index]) return;
  dailyCoach.busy = true;
  setDailySyncStatus('正在保存句子学习进度…', 'saving');
  document.querySelectorAll('#daily-task-mount button, #daily-task-mount textarea')
    .forEach(el => { el.disabled = true; });

  const item = task.sentence;
  const wasNew = !item.last_reviewed;
  const fields = computeNextReview(grade, item, undefined, { produced: meta.independent });
  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'UPDATE_SENTENCE_REVIEW',
      id: item.id,
      skill: item.skill,
      fields,
      correct: grade !== 'again'
    });
    if (!resp?.ok) throw new Error(resp?.error || '保存失败');
    Object.assign(item, fields);
    dailyCoach.reviewed++;
    if (grade !== 'again') dailyCoach.correct++;
    recordDailyActiveRecall(task, grade, meta);
    if (grade === 'again') {
      queueDailySentenceTask(task, { reinforcement: false });
    } else if (wasNew && !task.reinforcement && !task.reinforcementScheduled) {
      task.reinforcementScheduled = true;
      queueDailySentenceTask(task, { reinforcement: true });
    }
    task.completed = true;
    task.resultHtml = feedbackHtml;
    showDailyTaskResult(feedbackHtml);
    setDailySyncStatus('句子技能进度已同步', 'saved');
  } catch (e) {
    dailyCoach.busy = false;
    setDailySyncStatus(`保存失败：${e.message}`, 'error');
    const status = document.getElementById('daily-sync-status');
    const retry = document.createElement('button');
    retry.className = 'btn-primary btn-sm';
    retry.textContent = '重试保存';
    retry.addEventListener('click', () => gradeDailySentence(task, grade, feedbackHtml, meta));
    status?.appendChild(retry);
  }
}

async function renderDailyGrammarTask(task, mount) {
  const point = task.point;
  mount.innerHTML = `
    <div class="daily-task-eyebrow">语法复习 · ${escapeHtml(topicName(point.topic))}</div>
    <div class="daily-grammar-point">${escapeHtml(point.point)}</div>
    ${point.explanation ? `<details class="daily-grammar-help"><summary>查看语法讲解</summary>${escapeHtml(point.explanation)}</details>` : ''}
    <div id="daily-grammar-card"><div class="loading">准备题目</div></div>`;
  let ex = pickGrammarExercise(point);
  if (!ex) {
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'GENERATE_GRAMMAR_FOR_POINT', point });
      if (resp?.ok) {
        point.exercises = resp.data;
        ex = pickGrammarExercise(point);
      }
    } catch {}
  }
  if (!dailyCoach.active || task !== dailyCoach.tasks[dailyCoach.index] || !mount.isConnected) return;
  const card = mount.querySelector('#daily-grammar-card');
  if (!ex) {
    card.innerHTML = `
      <div class="empty-state">暂时无法生成这道题，语法点会保留在待复习中。</div>
      <button id="btn-daily-skip" class="btn-secondary">跳过这一项</button>`;
    card.querySelector('#btn-daily-skip').addEventListener('click', advanceDailyCoach);
    return;
  }
  card.innerHTML = renderGrammarCardHtml(ex, 0, { mode: 'review' });
  bindGrammarCard(card, ex, 0, dailyGrammarSession, msg => setDailySyncStatus(msg, 'error'), {
    onResult: (isCorrect, { type }) => persistDailyGrammar(task, ex, isCorrect, type)
  });
}

async function persistDailyGrammar(task, ex, isCorrect, type) {
  if (dailyCoach.busy || task !== dailyCoach.tasks[dailyCoach.index]) return;
  dailyCoach.busy = true;
  setDailySyncStatus('正在保存语法进度…', 'saving');
  const point = task.point;
  const now = new Date().toISOString();
  const nextExercise = {
    ...ex,
    used: isCorrect ? (ex.used || 0) + 1 : (ex.used || 0),
    missed: !isCorrect,
    missed_at: isCorrect ? ex.missed_at || null : now
  };
  const exercises = (Array.isArray(point.exercises) ? point.exercises : [])
    .map(item => item === ex ? nextExercise : item);
  const produced = isCorrect && type === 'compose';
  const fields = computeNextReview(isCorrect ? 'good' : 'again', point, undefined, { produced });

  const save = async () => {
    try {
      const resp = await chrome.runtime.sendMessage({
        type: 'UPDATE_GRAMMAR_REVIEW',
        id: point.id,
        fields: { ...fields, exercises },
        correct: isCorrect
      });
      if (!resp?.ok) throw new Error(resp?.error || '保存失败');
      Object.assign(point, fields, { exercises });
      dailyCoach.reviewed++;
      if (isCorrect) dailyCoach.correct++;
      setDailySyncStatus('已同步', 'saved');
      task.completed = true;
      task.resultHtml = isCorrect
        ? '<div class="daily-answer good">✓ 语法进度已保存</div>'
        : '<div class="daily-answer bad">这道题已加入错题，下次会优先复习。</div>';
      showDailyTaskResult(task.resultHtml);
    } catch (e) {
      dailyCoach.busy = false;
      setDailySyncStatus(`保存失败：${e.message}`, 'error');
      const status = document.getElementById('daily-sync-status');
      const retry = document.createElement('button');
      retry.className = 'btn-primary btn-sm';
      retry.textContent = '重试保存';
      retry.addEventListener('click', () => {
        dailyCoach.busy = true;
        retry.remove();
        save();
      });
      status?.appendChild(retry);
    }
  };
  await save();
}

function setDailySyncStatus(text, state = '') {
  const el = document.getElementById('daily-sync-status');
  if (!el) return;
  el.className = `daily-sync-status ${state}`;
  el.textContent = text;
}

function advanceDailyCoach() {
  if (!dailyCoach.active) return;
  stopDailyPronRec();
  dailyCoach.busy = false;
  dailyCoach.index++;
  if (dailyCoach.index >= dailyCoach.tasks.length) finishDailyCoach();
  else renderDailyCoach();
}

function finishDailyCoach() {
  dailyCoach.finished = true;
  dailyCoach.busy = false;
  celebrate();
  renderDailyCoachSummary();
}

function renderDailyCoachSummary() {
  const el = document.getElementById('today-area');
  const minutes = Math.max(1, Math.round((Date.now() - dailyCoach.startedAt) / 60000));
  const pct = dailyCoach.reviewed
    ? Math.round(dailyCoach.correct / dailyCoach.reviewed * 100)
    : 0;
  const recallPct = dailyCoach.learningChecks
    ? Math.round(dailyCoach.independentRecalls / dailyCoach.learningChecks * 100)
    : 0;
  const avgRecallSeconds = dailyCoach.learningChecks
    ? Math.max(1, Math.round(dailyCoach.responseMs / dailyCoach.learningChecks / 1000))
    : 0;
  el.innerHTML = `
    <div class="daily-complete">
      <div class="daily-complete-icon">🎉</div>
      <h2>今天的学习计划完成了</h2>
      <p>用时 ${minutes} 分钟 · 完成 ${dailyCoach.reviewed} 次计划复习</p>
      <div class="daily-complete-metrics">
        <div><strong>${pct}%</strong><span>计划正确率</span></div>
        <div><strong>${dailyCoach.independentRecalls}</strong><span>独立回忆成功</span></div>
        <div><strong>${recallPct}%</strong><span>无提示回忆率</span></div>
        <div><strong>${avgRecallSeconds ? `${avgRecallSeconds}s` : '—'}</strong><span>平均回忆时间</span></div>
      </div>
      <div class="daily-complete-note">
        新内容已经完成延迟复测；答错和依赖提示的内容会继续强化。
      </div>
      <button id="btn-daily-home" class="btn-primary">返回今日首页</button>
      <button id="btn-daily-stats" class="btn-secondary">查看学习数据</button>
    </div>`;
  document.getElementById('btn-daily-home').addEventListener('click', resetDailyCoach);
  document.getElementById('btn-daily-stats').addEventListener('click', () => {
    resetDailyCoach(false);
    document.querySelector('.tab[data-tab="stats"]').click();
  });
}

function exitDailyCoach() {
  if (dailyCoach.index > 0 && !confirm('退出今日计划？已完成的进度会保留，下次会根据最新状态重新生成。')) return;
  stopDailyPronRec();
  resetDailyCoach();
}

function resetDailyCoach(render = true) {
  Object.assign(dailyCoach, {
    active: false,
    finished: false,
    tasks: [],
    index: 0,
    startedAt: 0,
    reviewed: 0,
    correct: 0,
    learningChecks: 0,
    independentRecalls: 0,
    hintsUsed: 0,
    responseMs: 0,
    capacityDecision: null,
    planSummary: null,
    busy: false
  });
  if (render) renderToday();
}

// ---- 每日造句挑战: one compose exercise a day, the production channel that
// unlocks 已掌握 (pass → grade 'good' with produced=true; a failed try can be
// retried without penalty — the challenge is a bonus, not a scheduled review)
async function renderComposeChallenge() {
  const el = document.getElementById('compose-challenge');
  if (!el) return;
  try {
    const { composeChallengeDay } = await chrome.storage.local.get('composeChallengeDay');
    if (composeChallengeDay === localDateStr()) {
      el.innerHTML = '<div class="compose-challenge done">✍️ 今日造句挑战已完成 ✓</div>';
      return;
    }
    const resp = await chrome.runtime.sendMessage({ type: 'GET_GRAMMAR_POINTS', options: { limit: 1000 } });
    if (!resp.ok || resp.data.length === 0) { el.innerHTML = ''; return; }
    const now = new Date().toISOString();
    // Target an UNPRODUCED point (the challenge exists to unlock production);
    // a produced point gains nothing here. Prefer a due one for relevance.
    // The pass latches `produced` only (see startComposeChallenge) — it never
    // reschedules — so picking a not-due point is safe.
    const target = resp.data.find(p => !p.produced && p.due_date && p.due_date <= now)
      || resp.data.find(p => !p.produced);
    if (!target) { el.innerHTML = ''; return; }
    el.innerHTML = `
      <div class="compose-challenge">
        <div class="compose-challenge-head">✍️ 今日造句挑战：<strong>${escapeHtml(target.point)}</strong></div>
        <button id="btn-compose-challenge" class="btn-secondary btn-sm">开始挑战</button>
        <div id="compose-challenge-mount"></div>
      </div>`;
    document.getElementById('btn-compose-challenge')
      .addEventListener('click', () => startComposeChallenge(target));
  } catch {
    el.innerHTML = '';
  }
}

async function startComposeChallenge(p) {
  const btn = document.getElementById('btn-compose-challenge');
  const mount = document.getElementById('compose-challenge-mount');
  btn.disabled = true;
  const pool = () => (Array.isArray(p.exercises) ? p.exercises : []);
  let ex = pool().find(e => e && e.type === 'compose' && !e.used)
    || pool().find(e => e && e.type === 'compose');
  if (!ex) {
    mount.innerHTML = '<div class="loading">AI 出题中</div>';
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'GENERATE_GRAMMAR_FOR_POINT', point: p });
      if (resp.ok) { p.exercises = resp.data; ex = pool().find(e => e && e.type === 'compose'); }
    } catch {}
    if (!ex) {
      mount.innerHTML = '<div class="empty-state">出题失败，请稍后再试</div>';
      btn.disabled = false;
      return;
    }
  }
  btn.classList.add('hidden');
  mount.innerHTML = renderGrammarCardHtml(ex, 0, { mode: 'review' });
  let challengeDone = false;
  bindGrammarCard(mount, ex, 0, grNullSession, msg => alert(msg), {
    onResult: async (isCorrect, { type }) => {
      if (challengeDone || !isCorrect || type !== 'compose') return; // pass-only
      challengeDone = true;
      ex.used = (ex.used || 0) + 1;
      ex.missed = false;
      // Bonus drill, NOT a scheduled review: latch `produced` (and recompute
      // mastery) only — do not advance the SM-2 schedule or count a review, so
      // a not-due point isn't pushed out and today's grammar count isn't inflated.
      p.produced = 1;
      p.mastery = masteryFor(p.interval || 0, 1);
      chrome.runtime.sendMessage({
        type: 'UPDATE_GRAMMAR_POINT', id: p.id,
        fields: { exercises: p.exercises, produced: 1, mastery: p.mastery }
      }).catch(() => {});
      await chrome.storage.local.set({ composeChallengeDay: localDateStr() });
      const head = document.querySelector('.compose-challenge-head');
      if (head) head.innerHTML = '✍️ 今日造句挑战已完成 ✓';
    }
  });
}

// ============================================================
// Word Library (paginated; supports bulk mode)
// ============================================================
const PAGE_SIZE = 50;
let libraryWords = [];   // accumulated pages
let libraryOffset = 0;
let libraryTotal = 0;
let bulkMode = false;
const bulkSelected = new Set();

function libraryOptions() {
  const options = {
    sort: document.getElementById('library-sort').value,
    search: document.getElementById('library-search').value.trim(),
    limit: PAGE_SIZE,
    offset: libraryOffset
  };
  const posFilter = document.getElementById('library-filter-pos').value;
  const freqFilter = document.getElementById('library-filter-freq').value;
  const masteryFilter = document.getElementById('library-filter-mastery').value;
  const tagFilter = document.getElementById('library-filter-tag').value;
  if (posFilter) options.posFilter = posFilter;
  if (freqFilter) options.freqFilter = freqFilter;
  if (masteryFilter !== '') options.masteryFilter = masteryFilter;
  if (tagFilter) options.tag = tagFilter;
  return options;
}

async function loadWordLibrary({ append = false } = {}) {
  const listEl = document.getElementById('word-list');
  const statusEl = document.getElementById('library-status');
  if (!append) {
    libraryOffset = 0;
    libraryWords = [];
    listEl.innerHTML = '<div class="loading">加载中</div>';
  }

  try {
    const response = await chrome.runtime.sendMessage({ type: 'GET_WORDS', options: libraryOptions() });
    if (response.ok) {
      libraryTotal = response.total || response.data.length;
      libraryWords = append ? [...libraryWords, ...response.data] : response.data;
      renderLibraryList();
      statusEl.textContent = libraryWords.length < libraryTotal
        ? `已显示 ${libraryWords.length} / ${libraryTotal} 个单词`
        : `共 ${libraryTotal} 个单词`;
    } else {
      listEl.innerHTML = `<div class="empty-state">加载失败：${escapeHtml(response.error)}</div>`;
    }
  } catch {
    listEl.innerHTML = '<div class="empty-state">无法加载单词库</div>';
  }
}

function renderLibraryList() {
  renderWordList(libraryWords, document.getElementById('word-list'), {
    onChanged: afterLibraryChange, notify: msg => alert(msg),
    bulk: bulkMode, selected: bulkSelected
  });
  document.getElementById('btn-load-more')
    .classList.toggle('hidden', libraryWords.length >= libraryTotal);
}

document.getElementById('btn-load-more').addEventListener('click', () => {
  libraryOffset += PAGE_SIZE;
  loadWordLibrary({ append: true });
});

document.getElementById('library-sort').addEventListener('change', () => loadWordLibrary());
document.getElementById('library-filter-pos').addEventListener('change', () => loadWordLibrary());
document.getElementById('library-filter-freq').addEventListener('change', () => loadWordLibrary());
document.getElementById('library-filter-mastery').addEventListener('change', () => loadWordLibrary());
document.getElementById('library-filter-tag').addEventListener('change', () => loadWordLibrary());

let searchTimer;
document.getElementById('library-search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => loadWordLibrary(), 300);
});

// ---- bulk mode (multi-select → tag/untag/reset/delete) ----
document.getElementById('btn-bulk-mode').addEventListener('click', () => {
  bulkMode = !bulkMode;
  bulkSelected.clear();
  document.getElementById('bulk-bar').classList.toggle('hidden', !bulkMode);
  document.getElementById('btn-bulk-mode').textContent = bulkMode ? '完成' : '批量';
  document.getElementById('bulk-select-all').checked = false;
  renderLibraryList();
  updateBulkCount();
});

document.getElementById('word-list').addEventListener('vm-selection-change', updateBulkCount);

function updateBulkCount() {
  document.getElementById('bulk-count').textContent = `已选 ${bulkSelected.size}`;
  document.getElementById('bulk-select-all').checked =
    libraryWords.length > 0 && libraryWords.every(w => bulkSelected.has(w.id));
}

document.getElementById('bulk-select-all').addEventListener('change', (e) => {
  if (e.target.checked) libraryWords.forEach(w => bulkSelected.add(w.id));
  else bulkSelected.clear();
  renderLibraryList();
  updateBulkCount();
});

async function runBulk(action) {
  if (bulkSelected.size === 0) { alert('请先勾选单词'); return; }
  const tag = document.getElementById('bulk-tag-input').value.trim();
  if ((action === 'tag' || action === 'untag') && !tag) { alert('请输入标签名'); return; }
  if (action === 'delete' && !confirm(`确定删除选中的 ${bulkSelected.size} 个单词？`)) return;
  if (action === 'reset' && !confirm(`确定把选中的 ${bulkSelected.size} 个单词重置为未学习？`)) return;
  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'BULK_WORDS', ids: [...bulkSelected], action, tag
    });
    if (resp.ok) {
      bulkSelected.clear();
      afterLibraryChange();
    } else {
      alert(resp.error || '操作失败');
    }
  } catch {
    alert('操作失败');
  }
}
document.getElementById('btn-bulk-tag').addEventListener('click', () => runBulk('tag'));
document.getElementById('btn-bulk-untag').addEventListener('click', () => runBulk('untag'));
document.getElementById('btn-bulk-reset').addEventListener('click', () => runBulk('reset'));
document.getElementById('btn-bulk-delete').addEventListener('click', () => runBulk('delete'));

// ============================================================
// CSV Import
// ============================================================
const importBtn = document.getElementById('btn-import-csv');
importBtn.addEventListener('click', () => {
  document.getElementById('csv-file-input').click();
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'IMPORT_PROGRESS') {
    const statusEl = document.getElementById('import-status');
    statusEl.classList.remove('hidden');
    if (message.phase === 'translating') {
      statusEl.textContent = `正在翻译 (${message.current}/${message.total})：${message.word}`;
    } else if (message.phase === 'saving') {
      statusEl.textContent = '翻译完成，正在保存到数据库...';
    }
  }
});

document.getElementById('csv-file-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  e.target.value = '';

  try {
    const text = await file.text();
    const words = parseCSV(text);
    if (words.length === 0) {
      alert('CSV 中没有找到有效的单词');
      return;
    }

    importBtn.disabled = true;
    importBtn.textContent = '导入中...';

    const statusEl = document.getElementById('import-status');
    const needsEnrich = words.some(w => !w.translation || !w.meaning_en);
    if (needsEnrich) {
      statusEl.classList.remove('hidden');
      statusEl.textContent = `准备翻译 ${words.length} 个单词...`;
    }

    const response = await chrome.runtime.sendMessage({ type: 'IMPORT_WORDS', words });

    importBtn.disabled = false;
    importBtn.textContent = '导入 CSV';

    if (response.ok) {
      let msg = `导入完成：${response.saved} 个新词`;
      if (response.skipped > 0) msg += `，${response.skipped} 个已存在跳过`;
      if (response.enriched > 0) msg += `，${response.enriched} 个已自动翻译`;
      statusEl.classList.remove('hidden');
      statusEl.textContent = msg;
      loadWordLibrary();
    } else {
      statusEl.classList.remove('hidden');
      statusEl.textContent = `导入失败：${response.error}`;
    }
  } catch {
    importBtn.disabled = false;
    importBtn.textContent = '导入 CSV';
    alert('导入失败：文件格式错误');
  }
});

// ============================================================
// Flashcard Practice (spaced repetition)
// ============================================================
const flashSession = createFlashcardSession({
  notify: (m) => alert(m),
  onComplete: ({ reviewed, mastered }) => {
    celebrate();
    alert(`本轮复习 ${reviewed} 个 · 已掌握 ${mastered}`);
    updateDueCount();
  }
});

document.getElementById('btn-start-practice').addEventListener('click', startPractice);

async function startPractice() {
  const mode = document.getElementById('flashcard-mode').value;
  const tag = document.getElementById('flashcard-tag').value;
  const area = document.getElementById('flashcard-area');
  const empty = document.getElementById('flashcard-empty');

  try {
    let cards;
    if (mode === 'due') {
      // due reviews first, then today's new-word quota (Anki-style split)
      cards = (await fetchDueSession({ tag })).cards;
    } else {
      const options = { sort: 'created_at.desc', limit: 500 };
      if (tag) options.tag = tag; // Worker filters by tag for every mode
      const response = await chrome.runtime.sendMessage({ type: 'GET_WORDS', options });
      if (!response.ok) throw new Error(response.error || '加载失败');
      cards = applyFlashcardMode(response.data, mode);
    }

    if (cards.length === 0) {
      area.classList.add('hidden');
      empty.classList.remove('hidden');
      empty.innerHTML = mode === 'due'
        ? '<p>今日任务已完成，没有待学的单词 🎉</p>'
        : mode === 'difficult'
          ? '<p>没有需要巩固的困难词 🎉</p>'
          : '<p>没有符合当前模式的单词</p>';
      return;
    }

    area.classList.remove('hidden');
    empty.classList.add('hidden');
    flashSession.start(cards);
  } catch {
    document.getElementById('flashcard-empty').classList.remove('hidden');
    document.getElementById('flashcard-empty').innerHTML = '<p>无法加载单词</p>';
  }
}

async function updateDueCount() {
  const el = document.getElementById('due-count');
  if (!el) return;
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_DUE_COUNTS' });
    if (resp.ok) {
      el.textContent = resp.total > 0
        ? `今日待复习 ${resp.reviews} 个 · 新词 ${resp.news} 个${resp.sentenceDue ? ` · 句子 ${resp.sentenceDue} 项` : ''}${resp.grammarDue ? ` · 语法 ${resp.grammarDue} 个` : ''}`
        : '今日任务已完成 ✓';
    }
  } catch {}
}

// ============================================================
// 句子记词 (sentence-based word learning)
// ============================================================
const sentenceSession = createSentenceSession({
  onComplete: ({ reviewed }) => {
    celebrate();
    alert(`本轮句子记词 ${reviewed} 个 👍`);
    updateSentenceDueCount();
  }
});

document.getElementById('btn-start-sentence').addEventListener('click', startSentence);

async function startSentence() {
  const mode = document.getElementById('sentence-mode').value;
  const tag = document.getElementById('sentence-tag').value;
  const area = document.getElementById('sentence-area');
  const empty = document.getElementById('sentence-empty');

  try {
    let cards;
    if (mode === 'due') {
      cards = (await fetchDueSession({ tag })).cards;
    } else {
      const options = { sort: 'created_at.desc', limit: 500 };
      if (tag) options.tag = tag;
      const response = await chrome.runtime.sendMessage({ type: 'GET_WORDS', options });
      if (!response.ok) throw new Error(response.error || '加载失败');
      cards = applyFlashcardMode(response.data, mode);
    }
    // only words that actually have a sentence to show (matches pickSentence)
    cards = cards.filter(c => (Array.isArray(c.examples) && c.examples.some(e => e && e.en)) || c.context);

    if (cards.length === 0) {
      area.classList.add('hidden');
      empty.classList.remove('hidden');
      empty.innerHTML = mode === 'due'
        ? '<p>今日没有待学的单词 🎉</p>'
        : '<p>这些单词还没有例句，先在词库里补全例句，或换个模式</p>';
      return;
    }

    area.classList.remove('hidden');
    empty.classList.add('hidden');
    sentenceSession.start(cards);
  } catch {
    document.getElementById('sentence-empty').classList.remove('hidden');
    document.getElementById('sentence-empty').innerHTML = '<p>无法加载单词</p>';
  }
}

async function updateSentenceDueCount() {
  const el = document.getElementById('sentence-due-count');
  if (!el) return;
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_DUE_COUNTS' });
    if (resp.ok) {
      // this tab learns vocab only, so gate on vocab workload (total also folds in grammarDue)
      const vocabDue = resp.reviews + resp.news;
      el.textContent = vocabDue > 0
        ? `今日待学 ${vocabDue} 个`
        : '今日任务已完成 ✓';
    }
  } catch {}
}

// ============================================================
// Grammar Practice (Full-page version — shows all exercises)
// ============================================================
const grammarSession = createGrammarSession(document.getElementById('grammar-stats'));
// 入库 button + 错题 capture for the generated point (shared factory with popup)
const grammarCapture = createGrammarCapture(msg => alert(msg));

document.getElementById('btn-generate-grammar').addEventListener('click', generateGrammar);
document.getElementById('btn-regenerate').addEventListener('click', generateGrammar);

async function generateGrammar() {
  const btn = document.getElementById('btn-generate-grammar');
  const regenBtn = document.getElementById('btn-regenerate');
  const area = document.getElementById('grammar-area');
  const type = document.getElementById('grammar-type').value;

  btn.disabled = true;
  btn.textContent = '生成中...';
  regenBtn.classList.add('hidden');
  area.innerHTML = '<div class="loading">AI 正在出题</div>';
  document.getElementById('grammar-point').classList.add('hidden');
  grammarSession.reset();

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'GENERATE_GRAMMAR',
      exerciseType: type
    });

    if (!response.ok) {
      area.innerHTML = `<div class="empty-state">${escapeHtml(response.error)}</div>`;
      return;
    }

    const data = response.data;
    const exercises = data.exercises || [];

    // Show grammar point (with an 入库 button so it can join the library)
    if (data.grammar_point) {
      const pointEl = document.getElementById('grammar-point');
      pointEl.innerHTML = `
        <div class="grammar-point-title">${escapeHtml(data.grammar_point)}</div>
        <div class="grammar-point-desc">${escapeHtml(data.grammar_explanation || '')}</div>
      `;
      grammarCapture.arm(data, pointEl);
      pointEl.classList.remove('hidden');
    }

    if (exercises.length === 0) {
      area.innerHTML = '<div class="empty-state">未能生成练习题，请重试</div>';
      return;
    }

    // Render all exercises at once; wrong answers become 错题 on the saved point
    area.innerHTML = exercises.map((ex, i) => renderGrammarCardHtml(ex, i, { numbered: true })).join('');
    exercises.forEach((ex, i) => bindGrammarCard(area, ex, i, grammarSession, msg => alert(msg), {
      onResult: (isCorrect, { explainEl }) => { if (!isCorrect) grammarCapture.onMiss(ex, explainEl); }
    }));

    regenBtn.classList.remove('hidden');
  } catch (e) {
    area.innerHTML = `<div class="empty-state">生成失败：${escapeHtml(e.message)}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '生成练习';
  }
}

// ---- 语法 hub：一次全量拉取，驱动 复习条 / 专题地图 / 点库 / 错题重刷 ----
const GRAMMAR_MASTERY_LABELS = ['不会', '模糊', '已掌握'];
let grammarRows = []; // full rows (incl. exercises) from the last hub refresh

async function refreshGrammarHub() {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_GRAMMAR_POINTS', options: { limit: 1000 } });
    grammarRows = resp.ok ? resp.data : [];
  } catch {
    grammarRows = [];
  }
  paintGrammarReviewBar();
  paintGrammarTopicMap();
  paintGrammarLibrary();
  paintGrammarMistakes();
}

function paintGrammarReviewBar() {
  const bar = document.getElementById('grammar-review-bar');
  // Don't resurrect the bar over an in-progress review: the 今日→语法复习 button
  // fires the tab handler (async refreshGrammarHub) AND startGrammarReview, which
  // race; without this guard a late refresh un-hides the bar atop the review.
  if (grReviewActive) { bar.classList.add('hidden'); return; }
  const now = new Date().toISOString();
  const due = grammarRows.filter(p => p.due_date && p.due_date <= now).length;
  if (due === 0) { bar.classList.add('hidden'); return; }
  document.getElementById('grammar-review-count').textContent = `今日待复习语法点：${due}`;
  document.getElementById('btn-start-grammar-review').classList.remove('hidden');
  bar.classList.remove('hidden');
}

function paintGrammarLibrary() {
  const block = document.getElementById('grammar-library-block');
  const list = document.getElementById('grammar-library-list');
  if (grammarRows.length === 0) { block.classList.add('hidden'); return; }
  document.getElementById('grammar-library-count').textContent = `（${grammarRows.length}）`;
  list.innerHTML = grammarRows.map(p => {
    const missed = (Array.isArray(p.exercises) ? p.exercises : []).filter(e => e && e.missed).length;
    return `
      <div class="grammar-lib-row" data-id="${escapeHtml(p.id)}">
        <span class="grammar-lib-point">${escapeHtml(p.point)}</span>
        ${missed ? `<span class="grammar-lib-missed">错题 ${missed}</span>` : ''}
        <span class="grammar-lib-topic">${escapeHtml(topicName(p.topic))}</span>
        <span class="grammar-lib-mastery m${p.mastery || 0}">${GRAMMAR_MASTERY_LABELS[p.mastery || 0]}</span>
        <button class="grammar-lib-del" title="删除">×</button>
      </div>`;
  }).join('');
  block.classList.remove('hidden');
}

document.getElementById('grammar-library-list').addEventListener('click', async (e) => {
  if (!e.target.classList.contains('grammar-lib-del')) return;
  const row = e.target.closest('.grammar-lib-row');
  if (!row || !confirm('删除这个语法点？（复习进度与错题一并删除）')) return;
  const resp = await chrome.runtime.sendMessage({ type: 'DELETE_GRAMMAR_POINT', id: row.dataset.id });
  if (!resp.ok) { alert('删除失败：' + resp.error); return; }
  grammarRows = grammarRows.filter(p => p.id !== row.dataset.id);
  // repaint the library too (updates the count and hides the block when empty)
  paintGrammarLibrary();
  paintGrammarReviewBar();
  paintGrammarTopicMap();
  paintGrammarMistakes();
});

// ---- 专题地图 (per-topic coverage + mastery, learn uncollected syllabus points) ----
function grammarTopicOf(p) {
  return GRAMMAR_TOPICS.some(t => t.slug === p.topic) ? p.topic : 'other';
}
// A syllabus sub-point counts as collected when a library point names it
// (loose containment match — AI names and syllabus names rarely match exactly)
function pointMatchesSub(p, sub) {
  return p.point === sub || p.point.includes(sub) || sub.includes(p.point);
}

function paintGrammarTopicMap() {
  const el = document.getElementById('grammar-topic-map');
  const byTopic = {};
  for (const p of grammarRows) (byTopic[grammarTopicOf(p)] = byTopic[grammarTopicOf(p)] || []).push(p);
  el.innerHTML = '<div class="gtm-grid">' + GRAMMAR_TOPICS.map(t => {
    const pts = byTopic[t.slug] || [];
    if (t.slug === 'other' && pts.length === 0) return '';
    const m2 = pts.filter(p => (p.mastery || 0) >= 2).length;
    const m1 = pts.filter(p => (p.mastery || 0) === 1).length;
    const denom = Math.max(t.subs.length, pts.length, 1);
    return `
      <button class="gtm-tile" data-topic="${t.slug}">
        <div class="gtm-name">${t.name}</div>
        <div class="gtm-count">收录 ${pts.length}${t.subs.length ? `/${t.subs.length}` : ''} · 掌握 ${m2}</div>
        <div class="gtm-bar">
          <i class="gtm-seg seg-2" style="width:${Math.round(m2 / denom * 100)}%"></i>
          <i class="gtm-seg seg-1" style="width:${Math.round(m1 / denom * 100)}%"></i>
        </div>
      </button>`;
  }).join('') + '</div><div id="gtm-detail" class="gtm-detail hidden"></div>';
  el.classList.remove('hidden');
}

function renderTopicDetail(slug) {
  const t = GRAMMAR_TOPICS.find(x => x.slug === slug);
  const detail = document.getElementById('gtm-detail');
  if (!t || !detail) return;
  const pts = grammarRows.filter(p => grammarTopicOf(p) === slug);
  const subsHtml = t.subs.map(sub => {
    const hit = pts.find(p => pointMatchesSub(p, sub));
    return `<div class="gtm-sub">
      <span class="gtm-sub-name">${escapeHtml(sub)}</span>
      ${hit
        ? `<span class="grammar-lib-mastery m${hit.mastery || 0}">${GRAMMAR_MASTERY_LABELS[hit.mastery || 0]}</span>`
        : `<button class="btn-secondary btn-sm" data-learn-sub="${escapeHtml(sub)}" data-learn-topic="${slug}">学习</button>`}
    </div>`;
  }).join('');
  const extra = pts.filter(p => !t.subs.some(sub => pointMatchesSub(p, sub)));
  detail.innerHTML = `
    <div class="gtm-detail-head"><strong>${t.name}</strong><button class="gtm-close btn-secondary btn-sm">收起</button></div>
    ${subsHtml || '<div class="reading-empty">该专题暂无预置子点</div>'}
    ${extra.length ? '<div class="gtm-extra-title">已收录的其他相关点</div>' + extra.map(p =>
      `<div class="gtm-sub"><span class="gtm-sub-name">${escapeHtml(p.point)}</span>
        <span class="grammar-lib-mastery m${p.mastery || 0}">${GRAMMAR_MASTERY_LABELS[p.mastery || 0]}</span></div>`).join('') : ''}
    <div id="gtm-lesson"></div>`;
  detail.classList.remove('hidden');
}

document.getElementById('grammar-topic-map').addEventListener('click', (e) => {
  const tile = e.target.closest('.gtm-tile');
  if (tile) { renderTopicDetail(tile.dataset.topic); return; }
  if (e.target.closest('.gtm-close')) {
    document.getElementById('gtm-detail').classList.add('hidden');
    return;
  }
  const learn = e.target.closest('[data-learn-sub]');
  if (learn && !learn.disabled) learnSyllabusPoint(learn);
});

// 学习 an uncollected syllabus point: one AI call returns a full lesson
// (explanation + examples + starter exercises) → preview → save (due now).
async function learnSyllabusPoint(btn) {
  const sub = btn.dataset.learnSub;
  const topic = btn.dataset.learnTopic;
  btn.disabled = true;
  btn.textContent = '生成中…';
  const lessonEl = document.getElementById('gtm-lesson');
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GENERATE_GRAMMAR_LESSON', point: sub, topic });
    if (!resp.ok) throw new Error(resp.error);
    const lesson = resp.data;
    lessonEl.innerHTML = `
      <div class="grammar-point-card">
        <div class="grammar-point-title">${escapeHtml(lesson.point || sub)}</div>
        <div class="grammar-point-desc">${escapeHtml(lesson.explanation || '')}</div>
        ${(Array.isArray(lesson.examples) ? lesson.examples : []).map(ex => `
          <div class="gtm-example"><div>${escapeHtml(ex.en || '')}</div><div class="gtm-example-zh">${escapeHtml(ex.zh || '')}</div></div>`).join('')}
        <button id="btn-save-lesson" class="btn-primary btn-sm">保存并加入复习</button>
      </div>`;
    lessonEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    document.getElementById('btn-save-lesson').addEventListener('click', async (e) => {
      e.target.disabled = true;
      e.target.textContent = '保存中…';
      try {
        const saveResp = await chrome.runtime.sendMessage({
          type: 'SAVE_GRAMMAR_POINTS',
          points: [{
            point: lesson.point || sub,
            topic: lesson.topic || topic,
            explanation: lesson.explanation || '',
            examples: Array.isArray(lesson.examples) ? lesson.examples : [],
            exercises: capExercisePool(null, lesson.exercises || []),
            source: 'syllabus'
          }]
        });
        if (!saveResp.ok) throw new Error(saveResp.error);
        await refreshGrammarHub();
        renderTopicDetail(topic); // re-open: the sub now shows as collected
      } catch (err) {
        e.target.disabled = false;
        e.target.textContent = '保存并加入复习';
        alert('保存失败：' + err.message);
      }
    });
  } catch (e2) {
    alert('生成失败：' + e2.message);
  } finally {
    // always re-enable: on the success path the preview is shown but the user
    // may decline to save and want to regenerate, so the 学习 button must live.
    btn.disabled = false;
    if (btn.textContent === '生成中…') btn.textContent = '学习';
  }
}

// ---- 错题重刷 (redo missed exercises; deliberately NOT a review) ----
function paintGrammarMistakes() {
  const block = document.getElementById('grammar-mistakes-block');
  const list = document.getElementById('grammar-mistakes-list');
  const items = [];
  for (const p of grammarRows) {
    for (const ex of (Array.isArray(p.exercises) ? p.exercises : [])) {
      if (ex && ex.missed && GRAMMAR_EX_TYPES.includes(ex.type)) items.push({ p, ex });
    }
  }
  if (items.length === 0) { block.classList.add('hidden'); return; }
  const countEl = document.getElementById('grammar-mistakes-count');
  countEl.textContent = `（${items.length}）`;
  list.innerHTML = items.map(({ p, ex }, i) => `
    <div class="gtm-mistake">
      <div class="gtm-mistake-point">${escapeHtml(p.point)}</div>
      ${renderGrammarCardHtml(ex, i, { mode: 'review' })}
    </div>`).join('');
  let cleared = 0;
  items.forEach(({ p, ex }, i) => bindGrammarCard(list, ex, i, grNullSession, msg => alert(msg), {
    onResult: (isCorrect) => {
      if (!isCorrect) return; // still a 错题
      // clearing a miss is bookkeeping, not a review — no SRS/dailyStats effects
      ex.missed = false;
      ex.used = (ex.used || 0) + 1;
      chrome.runtime.sendMessage({
        type: 'UPDATE_GRAMMAR_POINT', id: p.id, fields: { exercises: p.exercises }
      }).catch(() => {});
      cleared++;
      countEl.textContent = `（剩余 ${items.length - cleared}）`;
    }
  }));
  block.classList.remove('hidden');
}

// ============================================================
// 语法复习 (SRS review of saved grammar points)
// ============================================================
// The exercise IS the recall test (no flip/self-grade): correct → good,
// wrong → again, exactly like quiz. produced latches only on a compose pass,
// mirroring the vocab production-gated mastery.
let grQueue = [];
let grIndex = 0;
let grDone = false;       // current point already graded (one grade per point)
let grReviewedCount = 0;
let grReviewActive = false; // a review session is on screen (guards the review bar)
// Only these render+bind in ui-shared; an off-spec AI type must be skipped, not
// served (it would paint a header-only card that can never report → soft-lock).
const GRAMMAR_EX_TYPES = ['fill', 'correct', 'compose'];
// bindGrammarCard needs a session; review keeps score via SRS, not 正确率
const grNullSession = { reset() {}, record() {} };

document.getElementById('btn-start-grammar-review').addEventListener('click', startGrammarReview);
document.getElementById('btn-gr-next').addEventListener('click', nextGrammarReview);
document.getElementById('btn-gr-explain').addEventListener('click', () => {
  document.getElementById('gr-explain').classList.remove('hidden');
  document.getElementById('btn-gr-explain').classList.add('hidden');
});

async function startGrammarReview() {
  const area = document.getElementById('grammar-review-area');
  try {
    const { points } = await fetchDueGrammarSession();
    if (points.length === 0) {
      refreshGrammarHub();
      return;
    }
    grQueue = points;
    grIndex = 0;
    grReviewedCount = 0;
    grReviewActive = true;
    document.getElementById('grammar-review-bar').classList.add('hidden');
    area.classList.remove('hidden');
    renderGrammarReview();
  } catch (e) {
    alert('无法加载语法复习：' + e.message);
  }
}

// Pick what to test on a due point:
// ① oldest 错题 → ② the mastery-unlocking compose (needs production, interval
// ripe) → ③ freshest unused non-compose → ④ least-served anything → ⑤ null
// (caller generates on demand).
function pickGrammarExercise(p) {
  const pool = (Array.isArray(p.exercises) ? p.exercises : [])
    .filter(e => e && GRAMMAR_EX_TYPES.includes(e.type));
  if (pool.length === 0) return null;
  const missed = pool.filter(e => e.missed)
    .sort((a, b) => (a.missed_at || '').localeCompare(b.missed_at || ''));
  if (missed.length) return missed[0];
  if (!p.produced && (p.interval || 0) >= 3) {
    const compose = pool.find(e => e.type === 'compose' && !e.used);
    if (compose) return compose;
  }
  const fresh = pool.filter(e => !e.used && e.type !== 'compose')
    .sort((a, b) => (b.added_at || '').localeCompare(a.added_at || ''));
  if (fresh.length) return fresh[0];
  return pool.slice().sort((a, b) => (a.used || 0) - (b.used || 0))[0];
}

async function renderGrammarReview() {
  const p = grQueue[grIndex];
  grDone = false;
  document.getElementById('gr-progress').textContent = `${grIndex + 1} / ${grQueue.length}`;
  document.getElementById('gr-topic-chip').textContent = topicName(p.topic);
  document.getElementById('gr-point-name').textContent = p.point;
  const cue = (Array.isArray(p.examples) ? p.examples : []).map(e => e && e.en).filter(Boolean)[0];
  const cueEl = document.getElementById('gr-cue');
  cueEl.textContent = cue || '';
  cueEl.classList.toggle('hidden', !cue);
  const explain = document.getElementById('gr-explain');
  explain.textContent = p.explanation || '（暂无讲解）';
  explain.classList.add('hidden');
  document.getElementById('btn-gr-explain').classList.remove('hidden');
  document.getElementById('gr-next-row').classList.add('hidden');

  const mount = document.getElementById('gr-exercise-mount');
  mount.innerHTML = '';
  let ex = pickGrammarExercise(p);
  if (!ex) {
    // pool empty (backfill hasn't reached this point yet) → one live call
    mount.innerHTML = '<div class="loading">AI 出题中</div>';
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'GENERATE_GRAMMAR_FOR_POINT', point: p });
      if (resp.ok) { p.exercises = resp.data; ex = pickGrammarExercise(p); }
    } catch {}
    if (!ex) {
      mount.innerHTML = '<div class="empty-state">出题失败，本题跳过（不计成绩）</div>';
      document.getElementById('gr-next-row').classList.remove('hidden');
      grDone = true; // skip: no grade recorded, point stays due
      return;
    }
    mount.innerHTML = '';
  }

  mount.innerHTML = renderGrammarCardHtml(ex, 0, { mode: 'review' });
  bindGrammarCard(mount, ex, 0, grNullSession, msg => alert(msg), {
    onResult: (isCorrect, { type }) => finishGrammarReview(p, ex, isCorrect, type)
  });
}

function finishGrammarReview(p, ex, isCorrect, type) {
  // Ignore a grade for the wrong point: `grDone` blocks a repeat on the current
  // card; the `p !== current` check blocks a late async judge callback from a
  // card the user has already advanced past (it must never grade the new point).
  if (grDone || p !== grQueue[grIndex]) return;
  grDone = true;
  grReviewedCount++;
  const now = new Date().toISOString();
  if (isCorrect) {
    ex.used = (ex.used || 0) + 1;
    ex.missed = false;
  } else {
    ex.missed = true; // becomes 错题, served first next time
    ex.missed_at = now;
  }
  // speaking a correct sentence with the pattern = production (unlocks 已掌握)
  const produced = isCorrect && type === 'compose';
  const fields = computeNextReview(isCorrect ? 'good' : 'again', p, undefined, { produced });
  Object.assign(p, fields);
  chrome.runtime.sendMessage({
    type: 'UPDATE_GRAMMAR_REVIEW',
    id: p.id,
    fields: { ...fields, exercises: p.exercises },
    correct: isCorrect
  }).catch(() => {});
  document.getElementById('gr-next-row').classList.remove('hidden');
}

async function nextGrammarReview() {
  if (grIndex < grQueue.length - 1) {
    grIndex++;
    renderGrammarReview();
  } else {
    document.getElementById('grammar-review-area').classList.add('hidden');
    grReviewActive = false; // session over — let the bar paint again
    celebrate();
    updateDueCount();
    await refreshGrammarHub();
    // nothing left due → repurpose the bar as the completion banner
    const bar = document.getElementById('grammar-review-bar');
    if (bar.classList.contains('hidden')) {
      document.getElementById('grammar-review-count').textContent =
        `本轮语法复习完成 🎉（共 ${grReviewedCount} 个）`;
      document.getElementById('btn-start-grammar-review').classList.add('hidden');
      bar.classList.remove('hidden');
    }
  }
}

// ============================================================
// Quiz (active recall)
// ============================================================
let quizWords = [];   // full library (distractor pool)
let quizQueue = [];   // words to test this session
let quizMode = 'cn2en'; // fixed for the session (don't re-read the dropdown per question)
let quizIndex = 0;
let quizCorrect = 0;
let quizAnswered = false;

document.getElementById('btn-start-quiz').addEventListener('click', startQuiz);
document.getElementById('btn-quiz-next').addEventListener('click', nextQuiz);
document.getElementById('btn-quiz-submit').addEventListener('click', submitSpelling);
document.getElementById('quiz-spell-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') submitSpelling();
});

async function startQuiz() {
  const mode = document.getElementById('quiz-mode').value;
  const scope = document.getElementById('quiz-scope').value;
  const tag = document.getElementById('quiz-tag').value;
  const area = document.getElementById('quiz-area');
  const empty = document.getElementById('quiz-empty');

  try {
    // Fetch the (tag-scoped) library so distractors draw from the same set; the
    // due queue itself comes from fetchDueSession (reviews + new-word quota).
    const options = { sort: 'created_at.desc', limit: 5000 };
    if (tag) options.tag = tag;
    const response = await chrome.runtime.sendMessage({ type: 'GET_WORDS', options });
    if (!response.ok) throw new Error(response.error || '加载失败');
    quizWords = response.data;

    let pool;
    if (scope === 'due') {
      pool = quizzable((await fetchDueSession({ tag })).cards, mode);
    } else {
      pool = quizzable(quizWords, mode);
    }

    // multiple choice needs at least 4 words in the library for distractors
    if (['cn2en', 'en2cn', 'cloze'].includes(mode) && quizWords.length < 4) {
      showQuizEmpty(area, empty, '<p>词库单词太少，选择题至少需要 4 个词</p>');
      return;
    }
    if (pool.length === 0) {
      showQuizEmpty(area, empty, scope === 'due'
        ? '<p>今天没有待学的单词可测验 🎉</p>'
        : ['cloze', 'dict'].includes(mode)
          ? '<p>没有带例句的单词，先用「补全数据」生成例句</p>'
          : '<p>词库为空，先添加一些单词</p>');
      return;
    }

    quizQueue = pool;
    quizMode = mode;
    quizIndex = 0;
    quizCorrect = 0;
    area.classList.remove('hidden');
    empty.classList.add('hidden');
    renderQuizQuestion();
  } catch (e) {
    document.getElementById('quiz-empty').classList.remove('hidden');
    document.getElementById('quiz-empty').innerHTML = `<p>无法加载单词：${escapeHtml(e.message)}</p>`;
  }
}

function showQuizEmpty(area, empty, html) {
  area.classList.add('hidden');
  empty.classList.remove('hidden');
  empty.innerHTML = html;
}

let quizTarget = ''; // spell: the word; dict: the example sentence

function renderQuizQuestion() {
  const mode = quizMode;
  const word = quizQueue[quizIndex];
  quizAnswered = false;

  document.getElementById('quiz-current').textContent = quizIndex + 1;
  document.getElementById('quiz-total').textContent = quizQueue.length;
  document.getElementById('quiz-feedback').classList.add('hidden');
  document.getElementById('btn-quiz-next').classList.add('hidden');

  const promptEl = document.getElementById('quiz-prompt');
  const optionsEl = document.getElementById('quiz-options');
  const spellEl = document.getElementById('quiz-spell');

  if (mode === 'spell' || mode === 'dict') {
    optionsEl.classList.add('hidden');
    optionsEl.innerHTML = '';
    spellEl.classList.remove('hidden');
    quizTarget = mode === 'spell' ? word.word : (word.examples?.[0]?.en || word.word);
    promptEl.innerHTML = `<button id="btn-quiz-replay" class="btn-quiz-replay" title="重听">🔊 ${mode === 'spell' ? '点击听发音' : '点击听整句'}</button>`;
    const input = document.getElementById('quiz-spell-input');
    input.value = '';
    input.disabled = false;
    input.placeholder = mode === 'spell' ? '输入你听到的单词' : '输入你听到的整句';
    document.getElementById('btn-quiz-submit').disabled = false;
    document.getElementById('btn-quiz-replay').addEventListener('click', () => speak(quizTarget));
    speak(quizTarget);
    input.focus();
  } else {
    spellEl.classList.add('hidden');
    optionsEl.classList.remove('hidden');
    const q = mode === 'cloze'
      ? buildClozeQuestion(word, quizWords)
      : buildChoiceQuestion(word, quizWords, mode);
    promptEl.textContent = q.promptText;
    optionsEl.innerHTML = q.options
      .map((o, i) => `<button class="quiz-option" data-i="${i}">${escapeHtml(o.text)}</button>`)
      .join('');
    optionsEl.querySelectorAll('.quiz-option').forEach((btn, i) => {
      btn.addEventListener('click', () => answerChoice(q, i, word));
    });
  }
}

function answerChoice(q, i, word) {
  if (quizAnswered) return;
  quizAnswered = true;
  const correct = q.options[i].correct;
  const btns = document.querySelectorAll('#quiz-options .quiz-option');
  btns.forEach((b, idx) => {
    b.disabled = true;
    if (q.options[idx].correct) b.classList.add('correct');
    else if (idx === i) b.classList.add('wrong');
  });
  finishQuizItem(word, correct, q.answer);
}

function submitSpelling() {
  if (quizAnswered) return;
  const word = quizQueue[quizIndex];
  const input = document.getElementById('quiz-spell-input');
  if (!input.value.trim()) return;
  quizAnswered = true;
  input.disabled = true;
  document.getElementById('btn-quiz-submit').disabled = true;
  // dictation is graded on whole-sentence similarity (lenient, ASR-style)
  const correct = quizMode === 'dict'
    ? similarity(input.value, quizTarget) >= 0.85
    : checkSpelling(input.value, word);
  finishQuizItem(word, correct, quizMode === 'dict' ? quizTarget : word.word);
}

// Grade the answer (correct → good, wrong → again), show feedback, reschedule.
function finishQuizItem(word, correct, answer) {
  if (correct) quizCorrect++;
  // spell / dict are production (you typed the word/sentence); cn2en/en2cn/cloze
  // are recognition (multiple choice) and don't prove unprompted recall
  const produced = correct && (quizMode === 'spell' || quizMode === 'dict');
  persistReview(word, correct ? 'good' : 'again', produced);

  // sentence modes also reveal the full example sentence
  const sentence = quizMode === 'dict' ? answer
    : quizMode === 'cloze' ? (word.examples?.[0]?.en || '') : '';

  const fb = document.getElementById('quiz-feedback');
  fb.className = 'quiz-feedback ' + (correct ? 'good' : 'bad');
  fb.innerHTML = `
    <div class="quiz-verdict">${correct ? '✓ 正确' : '✗ 错误'}</div>
    ${sentence ? `<div class="quiz-answer-sentence">${escapeHtml(sentence)}</div>` : ''}
    <div class="quiz-answer"><strong>${escapeHtml(word.word)}</strong> ${escapeHtml(word.phonetic || '')} — ${escapeHtml(word.translation || '')}</div>
    ${word.meaning_en ? `<div class="quiz-answer-en">${escapeHtml(word.meaning_en)}</div>` : ''}
  `;
  fb.classList.remove('hidden');
  document.getElementById('btn-quiz-next').classList.remove('hidden');
  document.getElementById('btn-quiz-next').textContent =
    quizIndex < quizQueue.length - 1 ? '下一题 →' : '完成';
}

function nextQuiz() {
  if (quizIndex < quizQueue.length - 1) {
    quizIndex++;
    renderQuizQuestion();
  } else {
    document.getElementById('quiz-area').classList.add('hidden');
    const empty = document.getElementById('quiz-empty');
    empty.classList.remove('hidden');
    const pct = Math.round(quizCorrect / quizQueue.length * 100);
    if (pct >= 60) celebrate();
    empty.innerHTML = `<p>测验完成：${quizCorrect} / ${quizQueue.length} 正确（${pct}%）</p>`;
    updateDueCount();
  }
}

// ============================================================
// Stats (habit loop + visualizations)
// ============================================================
// review count → heatmap intensity level (shared by heatmap and today strip)
function heatLevel(r) {
  return r === 0 ? 0 : r < 10 ? 1 : r < 25 ? 2 : r < 50 ? 3 : 4;
}

// GitHub-style calendar of the last ~26 weeks (grid flows column-wise, 7 rows)
function heatmapHtml(history) {
  const cells = [];
  const today = new Date();
  const start = new Date(today);
  start.setDate(start.getDate() - 181);
  start.setDate(start.getDate() - start.getDay()); // align to a week start (Sunday)
  for (const d = new Date(start); d <= today; d.setDate(d.getDate() + 1)) {
    const key = localDateStr(d);
    const r = history[key]?.r || 0;
    cells.push(`<i class="hm-cell hm-${heatLevel(r)}" title="${key}：${r} 次复习"></i>`);
  }
  return `<div class="stats-block">
    <div class="stats-block-title">打卡热力图（近半年）</div>
    <div class="heatmap">${cells.join('')}</div>
  </div>`;
}

// Due forecast for the next 7 days (overdue collapses into "today")
function forecastHtml(words, sentenceSkills = []) {
  const buckets = new Array(7).fill(0);
  const todayMs = new Date(`${localDateStr()}T00:00:00`).getTime();
  for (const w of words) {
    if (!w.due_date || !w.last_reviewed) continue; // only cards already in rotation
    const dueMs = new Date(`${localDateStr(new Date(w.due_date))}T00:00:00`).getTime();
    const diff = Math.max(0, Math.round((dueMs - todayMs) / 86400000));
    if (diff <= 6) buckets[diff]++;
  }
  for (const item of sentenceSkills) {
    if (!item.due_date || !item.last_reviewed) continue;
    const dueMs = new Date(`${localDateStr(new Date(item.due_date))}T00:00:00`).getTime();
    const diff = Math.max(0, Math.round((dueMs - todayMs) / 86400000));
    if (diff <= 6) buckets[diff]++;
  }
  const max = Math.max(1, ...buckets);
  const labels = ['今天', '明天', '+2', '+3', '+4', '+5', '+6'];
  const cols = buckets.map((n, i) => `
    <div class="fc-col">
      <div class="fc-n">${n}</div>
      <div class="fc-bar-wrap"><div class="fc-bar" style="height:${Math.max(2, Math.round(n / max * 100))}%"></div></div>
      <div class="fc-label">${labels[i]}</div>
    </div>`).join('');
  return `<div class="stats-block">
    <div class="stats-block-title">未来 7 天到期预测</div>
    <div class="forecast">${cols}</div>
  </div>`;
}

// Cumulative library size over the last 26 weeks (inline SVG polyline)
function growthHtml(words) {
  const WEEKS = 26;
  const now = Date.now();
  const created = words.map(w => new Date(w.created_at).getTime()).sort((a, b) => a - b);
  const counts = [];
  for (let i = 0; i < WEEKS; i++) {
    const boundary = now - (WEEKS - 1 - i) * 7 * 86400000;
    let n = 0;
    while (n < created.length && created[n] <= boundary) n++;
    counts.push(n);
  }
  const max = Math.max(1, counts[WEEKS - 1]);
  const pts = counts
    .map((c, i) => `${(i / (WEEKS - 1) * 100).toFixed(1)},${(42 - c / max * 38).toFixed(1)}`)
    .join(' ');
  return `<div class="stats-block">
    <div class="stats-block-title">词库成长曲线（近半年，现 ${counts[WEEKS - 1]} 词）</div>
    <svg class="growth-svg" viewBox="0 0 100 44" preserveAspectRatio="none">
      <polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke"/>
    </svg>
  </div>`;
}

// Memory retention over the last `days`: correct mature reviews / total mature
// reviews (c / (r - n)). Returns { pct, reviews } or { pct: null } when there's
// no mature-review data yet.
function retentionOverDays(history, days) {
  const cutoff = localDateStr(new Date(Date.now() - (days - 1) * 86400000));
  let correct = 0, mature = 0;
  for (const [day, v] of Object.entries(history || {})) {
    if (day < cutoff) continue;
    mature += Math.max(0, (v.r || 0) - (v.n || 0));
    correct += v.c || 0;
  }
  return mature > 0 ? { pct: Math.round(correct / mature * 100), reviews: mature } : { pct: null, reviews: 0 };
}

function retentionHtml(ret) {
  if (ret.pct == null) {
    return `<div class="stats-block"><div class="stats-block-title">记忆保持率（近 30 天）</div>
      <div class="reading-empty">还没有足够的复习数据，复习几天后这里会显示你的记忆保持率。</div></div>`;
  }
  // ~85–90% is the healthy SRS band; below → intervals too long, well above → too short
  const band = ret.pct >= 85 && ret.pct <= 92 ? '刚好' : ret.pct < 85 ? '偏低（间隔可能太长）' : '偏高（复习或许过于频繁）';
  const cls = ret.pct >= 85 && ret.pct <= 92 ? 'ret-good' : ret.pct < 85 ? 'ret-low' : 'ret-high';
  return `<div class="stats-block">
    <div class="stats-block-title">记忆保持率（近 30 天）</div>
    <div class="retention-row">
      <span class="retention-pct ${cls}">${ret.pct}%</span>
      <span class="retention-note">${band} · 基于 ${ret.reviews} 次复习（理想区间 85–90%）</span>
    </div>
  </div>`;
}

async function renderStats() {
  const el = document.getElementById('stats-area');
  el.innerHTML = '<div class="loading">加载中</div>';
  try {
    const [wordsResp, daily, counts, hist, grammarResp, sentenceResp] = await Promise.all([
      chrome.runtime.sendMessage({ type: 'GET_WORDS', options: { limit: 5000 } }),
      chrome.runtime.sendMessage({ type: 'GET_DAILY_STATS' }),
      chrome.runtime.sendMessage({ type: 'GET_DUE_COUNTS' }),
      chrome.runtime.sendMessage({ type: 'GET_REVIEW_HISTORY' }),
      chrome.runtime.sendMessage({ type: 'GET_GRAMMAR_POINTS', options: { limit: 1000, slim: true } }).catch(() => null),
      chrome.runtime.sendMessage({ type: 'GET_SENTENCE_SKILLS', options: { limit: 1000 } }).catch(() => null)
    ]);
    if (!wordsResp.ok) throw new Error(wordsResp.error || '加载失败');

    const words = wordsResp.data;
    const total = wordsResp.total || words.length;
    const buckets = [0, 0, 0];
    words.forEach(w => { buckets[Math.min(2, Math.max(0, w.mastery || 0))]++; });
    const dueTotal = counts?.ok ? counts.total : 0;
    const s = daily?.ok ? daily : { todayCount: 0, streak: 0 };
    const history = hist?.ok ? hist.history : {};
    // bars are over the words actually counted (≤5000 fetched), so they fill to 100%
    const counted = buckets[0] + buckets[1] + buckets[2];
    const pct = (n) => counted ? Math.round(n / counted * 100) : 0;
    const ret = retentionOverDays(history, 30);

    el.innerHTML = `
      <div class="stats-grid">
        <div class="stat-tile"><div class="stat-num">${s.todayCount || 0}</div><div class="stat-label">今日复习</div></div>
        <div class="stat-tile"><div class="stat-num">${s.streak || 0}</div><div class="stat-label">连续打卡(天)</div></div>
        <div class="stat-tile"><div class="stat-num">${total}</div><div class="stat-label">总词数</div></div>
        <div class="stat-tile"><div class="stat-num">${dueTotal}</div><div class="stat-label">今日待学</div></div>
      </div>
      ${grammarStatLine(grammarResp, daily)}
      ${sentenceStatLine(sentenceResp, daily)}
      ${retentionHtml(ret)}
      <div class="mastery-overview">
        <div class="mastery-bar">
          <div class="mastery-seg seg-0" style="width:${pct(buckets[0])}%" title="不会 ${buckets[0]}"></div>
          <div class="mastery-seg seg-1" style="width:${pct(buckets[1])}%" title="学习中 ${buckets[1]}"></div>
          <div class="mastery-seg seg-2" style="width:${pct(buckets[2])}%" title="已掌握 ${buckets[2]}"></div>
        </div>
        <div class="mastery-legend">
          <span><i class="dot seg-0"></i>不会 ${buckets[0]}</span>
          <span><i class="dot seg-1"></i>学习中 ${buckets[1]}</span>
          <span><i class="dot seg-2"></i>已掌握 ${buckets[2]}</span>
        </div>
      </div>
      ${heatmapHtml(history)}
      ${forecastHtml(words, sentenceResp?.ok ? sentenceResp.data : [])}
      ${growthHtml(words)}
      <div id="leech-board"></div>`;
    renderLeechBoard();
  } catch (e) {
    el.innerHTML = `<div class="empty-state">无法加载统计：${escapeHtml(e.message)}</div>`;
  }
}

// One-line grammar-library summary for the 数据 tab (hidden while empty)
function grammarStatLine(grammarResp, daily) {
  if (!grammarResp?.ok || !grammarResp.total) return '';
  const mastered = grammarResp.data.filter(p => (p.mastery || 0) >= 2).length;
  const today = daily?.ok ? (daily.todayGrammar || 0) : 0;
  return `<div class="grammar-stat-line">📚 语法点 ${grammarResp.total} 个 · 已掌握 ${mastered} 个 · 今日语法复习 ${today} 次</div>`;
}

function sentenceStatLine(sentenceResp, daily) {
  if (!sentenceResp?.ok || !sentenceResp.data?.length) return '';
  const sentenceCount = new Set(sentenceResp.data.map(item => item.id)).size;
  const reconstruct = sentenceResp.data
    .filter(item => item.skill === 'reconstruct' && (item.mastery || 0) >= 2).length;
  const dictation = sentenceResp.data
    .filter(item => item.skill === 'dictation' && (item.mastery || 0) >= 2).length;
  const today = daily?.ok ? (daily.todaySentence || 0) : 0;
  return `<div class="grammar-stat-line">🗣️ 句子 ${sentenceCount} 个 · 重构掌握 ${reconstruct} · 听写掌握 ${dictation} · 今日复习 ${today} 次</div>`;
}

// 顽固词 (leeches): words forgotten many times (high lapses) — repetition isn't
// working, so offer to have the AI re-frame them (fresh mnemonic + examples).
const LEECH_MIN_LAPSES = 4;
async function renderLeechBoard() {
  const board = document.getElementById('leech-board');
  if (!board) return;
  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'GET_WORDS', options: { sort: 'lapses.desc', limit: 20 }
    });
    const leeches = (resp.ok ? resp.data : []).filter(w => (w.lapses || 0) >= LEECH_MIN_LAPSES);
    if (leeches.length === 0) { board.innerHTML = ''; return; }
    board.innerHTML = `<div class="stats-block">
      <div class="stats-block-title">顽固词（屡记屡忘 · 遗忘 ≥${LEECH_MIN_LAPSES} 次）</div>
      <div class="leech-list">${leeches.map((w, i) => `
        <div class="leech-item" data-i="${i}">
          <span class="leech-word">${escapeHtml(w.word)}</span>
          <span class="leech-lapses">忘 ${w.lapses} 次</span>
          <span class="leech-tr">${escapeHtml(w.translation || '')}</span>
          <button class="btn-secondary btn-sm btn-reform" data-i="${i}">AI 换记法</button>
        </div>`).join('')}</div>
    </div>`;
    board.querySelectorAll('.btn-reform').forEach(btn => {
      btn.addEventListener('click', async () => {
        const w = leeches[btn.dataset.i];
        btn.disabled = true;
        btn.textContent = '生成中…';
        try {
          const r = await chrome.runtime.sendMessage({ type: 'ENRICH_ONE', word: w, reform: true });
          if (r.ok) {
            btn.textContent = '已换 ✓';
            const row = btn.closest('.leech-item');
            row.insertAdjacentHTML('beforeend',
              `<div class="leech-mnemonic">${escapeHtml(r.data.mnemonic || '（无助记）')}</div>`);
          } else {
            btn.disabled = false; btn.textContent = 'AI 换记法';
            alert(r.error || '换记法失败');
          }
        } catch {
          btn.disabled = false; btn.textContent = 'AI 换记法';
          alert('换记法失败');
        }
      });
    });
  } catch {
    board.innerHTML = '';
  }
}

// ============================================================
// Pronunciation practice (speech recognition + scoring)
// ============================================================
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
let pronQueue = [];
let pronIndex = 0;
let pronRec = null;        // active recognition instance
let pronDone = false;      // current item already scored (pass OR fail)
let pronPersisted = false; // current item already sent to SRS (guards double-review)
let pronNoResultStreak = 0; // consecutive rounds with no result (silent end or error)
let pronStream = null;      // mic stream driving the level meter
let pronAudioCtx = null;
let pronMeterRAF = 0;

// Review the current word once at most, then advance.
function reviewCurrentPron() {
  const w = pronQueue[pronIndex];
  // speaking the word (or self-rating you can) is production
  if (w && !pronPersisted) { persistReview(w, 'good', true); pronPersisted = true; }
  nextPron();
}

document.getElementById('btn-start-pronounce').addEventListener('click', startPronounce);
document.getElementById('btn-pron-play').addEventListener('click', () => {
  const w = pronQueue[pronIndex]; if (w) speak(w.word);
});
document.getElementById('btn-pron-record').addEventListener('click', recordPron);
document.getElementById('btn-pron-next').addEventListener('click', nextPron);
document.getElementById('btn-pron-mastered').addEventListener('click', reviewCurrentPron);
document.getElementById('btn-pron-yes').addEventListener('click', reviewCurrentPron);
document.getElementById('btn-pron-no').addEventListener('click', nextPron);

async function startPronounce() {
  stopPronRec(); // abort any in-flight recognition before (re)starting a round
  pronNoResultStreak = 0;
  const scope = document.getElementById('pronounce-scope').value;
  const tag = document.getElementById('pronounce-tag').value;
  const area = document.getElementById('pronounce-area');
  const empty = document.getElementById('pronounce-empty');

  try {
    let words;
    if (scope === 'due') {
      words = (await fetchDueSession({ tag })).cards.filter(w => w.word);
    } else {
      const options = { sort: 'created_at.desc', limit: 500 };
      if (tag) options.tag = tag;
      const resp = await chrome.runtime.sendMessage({ type: 'GET_WORDS', options });
      if (!resp.ok) throw new Error(resp.error || '加载失败');
      words = resp.data.filter(w => w.word);
    }
    if (!words.length) {
      area.classList.add('hidden');
      empty.classList.remove('hidden');
      empty.innerHTML = scope === 'due'
        ? '<p>今天没有待学的单词需要练习 🎉</p>'
        : '<p>词库为空，先添加一些单词</p>';
      return;
    }
    pronQueue = words;
    pronIndex = 0;
    area.classList.remove('hidden');
    empty.classList.add('hidden');
    renderPron();
  } catch (e) {
    document.getElementById('pronounce-empty').classList.remove('hidden');
    document.getElementById('pronounce-empty').innerHTML = `<p>无法加载单词：${escapeHtml(e.message)}</p>`;
  }
}

function renderPron() {
  stopPronRec();
  pronDone = false;
  pronPersisted = false;
  const w = pronQueue[pronIndex];
  document.getElementById('pron-current').textContent = pronIndex + 1;
  document.getElementById('pron-total').textContent = pronQueue.length;
  document.getElementById('pron-word').textContent = w.word;
  document.getElementById('pron-phon').textContent = w.phonetic || '';
  document.getElementById('pron-feedback').classList.add('hidden');
  document.getElementById('pron-next-row').classList.add('hidden');
  document.getElementById('btn-pron-mastered').classList.remove('hidden'); // shown for fail; hidden on pass in finishPron

  const recordBtn = document.getElementById('btn-pron-record');
  const selfrate = document.getElementById('pron-selfrate');
  if (SpeechRec) {
    recordBtn.classList.remove('hidden');
    recordBtn.disabled = false;
    recordBtn.textContent = '🎤 点击朗读';
    // keep the self-rate fallback visible once repeated rounds produced no result
    selfrate.classList.toggle('hidden', pronNoResultStreak < 2);
  } else {
    // graceful degradation: no speech recognition → listen & self-rate
    recordBtn.classList.add('hidden');
    selfrate.classList.remove('hidden');
  }
  speak(w.word); // play the target once
}

function recordPron() {
  if (!SpeechRec || pronDone) return;
  const w = pronQueue[pronIndex];
  const btn = document.getElementById('btn-pron-record');
  stopPronRec();

  const rec = new SpeechRec();
  pronRec = rec;
  rec.lang = 'en-US';
  rec.interimResults = false;
  rec.maxAlternatives = 3;
  btn.disabled = true;
  btn.textContent = '🎤 聆听中…';
  let got = false;
  let heard = false;   // onspeechstart fired — the mic delivered actual speech
  let errored = false;

  rec.onaudiostart = () => { if (pronRec === rec) btn.textContent = '🎤 录音中，请朗读…'; };
  rec.onspeechstart = () => {
    heard = true;
    if (pronRec === rec) btn.textContent = '🎤 听到了…';
  };
  rec.onresult = (e) => {
    got = true;
    pronNoResultStreak = 0;
    const alts = [...e.results[0]].map(r => r.transcript);
    finishPron(w, bestScore(alts, w.word));
  };
  rec.onerror = (e) => {
    if (pronRec !== rec || e.error === 'aborted') return; // intentional abort / superseded
    errored = true;
    notePronFailure();
    const msg = {
      'not-allowed': '麦克风被拒绝，请在浏览器允许麦克风权限',
      'service-not-allowed': '麦克风被拒绝，请在浏览器允许麦克风权限',
      'no-speech': '没听清，请再试一次',
      'network': '语音识别需要联网',
      'audio-capture': '未检测到麦克风'
    }[e.error] || '识别失败，请重试';
    showPronMsg(msg);
    btn.disabled = false;
    btn.textContent = '🎤 重试';
  };
  rec.onend = () => {
    stopPronMeter();
    if (pronRec !== rec) {
      // Aborted by stopPronRec (tab switch / advance / superseded). If no newer
      // recognition took over (pronRec===null) and this card was never answered,
      // the button is stuck mid-listening — restore it so the 🎤 isn't dead when
      // the user returns to the tab. (A newer record set pronRec≠null owns the UI.)
      if (pronRec === null && !pronDone &&
          document.getElementById('pron-next-row').classList.contains('hidden')) {
        btn.disabled = false;
        btn.textContent = '🎤 点击朗读';
      }
      return;
    }
    pronRec = null;
    if (got || pronDone || errored) return;
    // ended with no result and no error: the classic "mic delivers silence" signature
    notePronFailure();
    showPronMsg(heard
      ? '识别服务没有返回结果，请检查网络后重试'
      : '没有听到任何声音：请检查 macOS 系统设置 → 隐私与安全性 → 麦克风 是否允许 Chrome，以及输入设备是否正确');
    btn.disabled = false;
    btn.textContent = '🎤 重试';
  };
  try { rec.start(); } catch {
    btn.disabled = false;
    btn.textContent = '🎤 点击朗读';
    return;
  }
  startPronMeter();
}

// After repeated dead-end rounds (mic or service), surface the self-rate path
// so a broken mic doesn't block practice.
function notePronFailure() {
  pronNoResultStreak++;
  if (pronNoResultStreak >= 2) document.getElementById('pron-selfrate').classList.remove('hidden');
}

function stopPronRec() {
  if (pronRec) {
    const rec = pronRec;
    pronRec = null; // cleared first so this rec's onend/onerror know they're stale
    try { rec.abort(); } catch {}
  }
  stopPronMeter();
}

// Live input-level meter while recording — makes "浏览器听不到我" visible.
async function startPronMeter() {
  if (!navigator.mediaDevices?.getUserMedia) return;
  const rec = pronRec;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    return; // recognition surfaces its own permission errors
  }
  if (pronRec !== rec) { // recording ended while we awaited the mic
    stream.getTracks().forEach(t => t.stop());
    return;
  }
  pronStream = stream;
  pronAudioCtx = new AudioContext();
  const analyser = pronAudioCtx.createAnalyser();
  analyser.fftSize = 512;
  pronAudioCtx.createMediaStreamSource(stream).connect(analyser);
  const buf = new Uint8Array(analyser.fftSize);
  const bar = document.getElementById('pron-meter-bar');
  document.getElementById('pron-meter').classList.remove('hidden');
  const tick = () => {
    analyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) { const d = (v - 128) / 128; sum += d * d; }
    bar.style.width = Math.min(100, Math.round(Math.sqrt(sum / buf.length) * 300)) + '%';
    pronMeterRAF = requestAnimationFrame(tick);
  };
  pronMeterRAF = requestAnimationFrame(tick);
}

function stopPronMeter() {
  if (pronMeterRAF) { cancelAnimationFrame(pronMeterRAF); pronMeterRAF = 0; }
  if (pronStream) { pronStream.getTracks().forEach(t => t.stop()); pronStream = null; }
  if (pronAudioCtx) { pronAudioCtx.close().catch(() => {}); pronAudioCtx = null; }
  document.getElementById('pron-meter').classList.add('hidden');
  document.getElementById('pron-meter-bar').style.width = '0%';
}

function finishPron(w, result) {
  if (pronDone) return;
  pronDone = true;
  // pass → schedule as reviewed (speaking is production); wrong → no SRS change (don't penalize mic/accent)
  if (result.pass) { persistReview(w, 'good', true); pronPersisted = true; }
  const pct = Math.round(result.ratio * 100);
  const fb = document.getElementById('pron-feedback');
  fb.className = 'pronounce-feedback ' + (result.pass ? 'good' : 'bad');
  fb.innerHTML = `
    <div class="pron-verdict">${result.pass ? '✓ 发音不错' : '✗ 再试试'}（相似度 ${pct}%）</div>
    <div class="pron-heard">你说的：${escapeHtml(result.transcript || '（未识别）')}</div>
    <div class="pron-target">目标：<strong>${escapeHtml(w.word)}</strong></div>`;
  fb.classList.remove('hidden');
  // A pass is already scheduled — 标记已掌握 only makes sense on a fail.
  document.getElementById('btn-pron-mastered').classList.toggle('hidden', result.pass);
  document.getElementById('pron-next-row').classList.remove('hidden');
  const btn = document.getElementById('btn-pron-record');
  btn.disabled = true;
  btn.textContent = '🎤 点击朗读';
}

function showPronMsg(msg) {
  const fb = document.getElementById('pron-feedback');
  fb.className = 'pronounce-feedback';
  fb.textContent = msg;
  fb.classList.remove('hidden');
}

function nextPron() {
  stopPronRec();
  if (pronIndex < pronQueue.length - 1) {
    pronIndex++;
    renderPron();
  } else {
    document.getElementById('pronounce-area').classList.add('hidden');
    const empty = document.getElementById('pronounce-empty');
    empty.classList.remove('hidden');
    celebrate();
    empty.innerHTML = '<p>本轮发音练习完成 🎉</p>';
    updateDueCount();
  }
}

// ============================================================
// 阅读 (article close-reading workbench)
// ============================================================
let readingItems = [];        // [{term, kind, translation, pos, freq_rank, context}]
let readingArticleWords = []; // vocab terms used to generate exercises
let readingTranslation = [];  // [{en, zh}]
let readingGrammar = [];      // [{point, explanation, example}]

async function refreshSentenceLibrary() {
  const list = document.getElementById('sentence-library-list');
  const count = document.getElementById('sentence-library-count');
  if (!list || !count) return;
  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'GET_SENTENCE_SKILLS',
      options: { limit: 1000 }
    });
    if (!resp?.ok) throw new Error(resp?.error || '加载失败');
    const grouped = new Map();
    for (const row of resp.data || []) {
      const item = grouped.get(row.id) || { ...row, skills: {} };
      item.skills[row.skill] = row;
      grouped.set(row.id, item);
    }
    const sentences = [...grouped.values()];
    count.textContent = sentences.length ? `（${sentences.length}）` : '';
    if (!sentences.length) {
      list.innerHTML = '<div class="reading-empty">还没有收藏句子。精读文章后，可在逐句翻译中收藏。</div>';
      return;
    }
    const masteryText = level => ['未学习', '学习中', '已掌握'][Math.max(0, Math.min(2, level || 0))];
    list.innerHTML = sentences.map((item, index) => `
      <div class="sentence-library-item" data-index="${index}">
        <button class="sentence-library-speak" title="朗读句子">🔊</button>
        <div class="sentence-library-content">
          <div class="sentence-library-en">${escapeHtml(item.text)}</div>
          ${item.translation ? `<div class="sentence-library-zh">${escapeHtml(item.translation)}</div>` : ''}
          <div class="sentence-library-skills">
            <span>重构：${masteryText(item.skills.reconstruct?.mastery)}</span>
            <span>听写：${masteryText(item.skills.dictation?.mastery)}</span>
          </div>
        </div>
        <button class="sentence-library-delete" title="删除句子">×</button>
      </div>`).join('');
    list.querySelectorAll('.sentence-library-speak').forEach((button, index) => {
      button.addEventListener('click', () => speak(sentences[index].text));
    });
    list.querySelectorAll('.sentence-library-delete').forEach((button, index) => {
      button.addEventListener('click', async () => {
        const item = sentences[index];
        if (!confirm('删除这个句子及其全部学习进度？')) return;
        button.disabled = true;
        const result = await chrome.runtime.sendMessage({ type: 'DELETE_SENTENCE', id: item.id });
        if (!result?.ok) {
          button.disabled = false;
          alert(`删除失败：${result?.error || '未知错误'}`);
          return;
        }
        refreshSentenceLibrary();
      });
    });
  } catch (e) {
    count.textContent = '';
    list.innerHTML = `<div class="reading-empty">句子库暂不可用：${escapeHtml(e.message)}</div>`;
  }
}

function splitSentences(text) {
  return text.replace(/\s+/g, ' ').match(/[^.!?]+[.!?]*/g) || [];
}

// first sentence of the article containing the term → saved as its context
function findContext(sentences, term) {
  let re;
  try {
    re = new RegExp(`\\b${String(term).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i');
  } catch {
    return '';
  }
  const hit = sentences.find(s => re.test(s));
  return hit ? hit.trim().slice(0, 300) : '';
}

document.getElementById('btn-analyze-article').addEventListener('click', startCloseReading);

// ---- PDF upload → extract text into the reading input ----
// pdf.js is loaded lazily (≈400KB) only when a PDF is actually opened, so it
// never weighs down the normal page load.
let pdfjsLibPromise = null;
function loadPdfjs() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import('./lib/vendor/pdf.min.mjs').then(mod => {
      // extension page is same-origin with the worker file — no web_accessible_resources needed
      mod.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('lib/vendor/pdf.worker.min.mjs');
      return mod;
    });
  }
  return pdfjsLibPromise;
}

async function extractPdfText(file) {
  const pdfjs = await loadPdfjs();
  const data = new Uint8Array(await file.arrayBuffer());
  const pdf = await pdfjs.getDocument({ data }).promise;
  const parts = [];
  const MAX_PAGES = 30; // bound work on huge PDFs
  for (let p = 1; p <= Math.min(pdf.numPages, MAX_PAGES); p++) {
    const content = await (await pdf.getPage(p)).getTextContent();
    parts.push(content.items.map(it => it.str).join(' '));
  }
  return { text: parts.join('\n').replace(/\s+\n/g, '\n').trim(), pages: pdf.numPages, read: Math.min(pdf.numPages, MAX_PAGES) };
}

document.getElementById('btn-upload-pdf').addEventListener('click', () => {
  document.getElementById('pdf-file-input').click();
});

document.getElementById('pdf-file-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  e.target.value = '';
  const statusEl = document.getElementById('reading-status');
  const btn = document.getElementById('btn-upload-pdf');
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = '解析中…';
  statusEl.textContent = '正在从 PDF 提取文字…';
  try {
    const { text, pages, read } = await extractPdfText(file);
    if (!text || text.length < 20) {
      statusEl.textContent = 'PDF 里没找到可提取的文字（可能是扫描图片型 PDF）';
    } else {
      document.getElementById('reading-input').value = text;
      statusEl.textContent = read < pages
        ? `已提取前 ${read}/${pages} 页，点「开始精读」`
        : `已提取 ${pages} 页文字，点「开始精读」`;
    }
  } catch (err) {
    statusEl.textContent = `PDF 解析失败：${err.message}`;
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});

async function startCloseReading() {
  const text = document.getElementById('reading-input').value.trim();
  const statusEl = document.getElementById('reading-status');
  const resultsEl = document.getElementById('reading-results');
  const btn = document.getElementById('btn-analyze-article');
  if (text.length < 40) {
    statusEl.textContent = '请先粘贴一段英文文章（至少几句话）';
    return;
  }

  btn.disabled = true;
  resultsEl.classList.remove('hidden');
  // reset each block to a loading state
  document.getElementById('reading-vocab-body').innerHTML = '<div class="loading">分析生词短语</div>';
  document.getElementById('reading-vocab-toolbar').classList.add('hidden');
  document.getElementById('reading-list').innerHTML = '';
  document.getElementById('reading-translation').innerHTML = '<div class="loading">翻译中</div>';
  document.getElementById('reading-grammar').innerHTML = '<div class="loading">分析语法</div>';
  document.getElementById('reading-exercise-area').innerHTML = '';
  document.getElementById('reading-exercise-stats').classList.add('hidden');
  document.getElementById('btn-reading-exercises').disabled = true;
  readingItems = [];
  readingArticleWords = [];
  readingTranslation = [];
  readingGrammar = [];

  // known-word set for de-duping vocab against the library
  let known = new Set();
  try {
    const libResp = await chrome.runtime.sendMessage({ type: 'GET_WORDS', options: { limit: 5000 } });
    known = new Set((libResp.ok ? libResp.data : []).map(w => w.word.toLowerCase()));
  } catch {}

  // Run the three analyses concurrently — only ~3 in-flight requests, well
  // under the provider's per-minute limit. Each block renders as it resolves,
  // and each render fn swallows its own errors so one failure won't reject the
  // whole batch.
  statusEl.textContent = '正在精读，请稍候…';
  await Promise.all([
    renderVocabBlock(text, known),
    renderTranslationBlock(text),
    renderGrammarBlock(text)
  ]);
  statusEl.textContent = '精读完成';
  btn.disabled = false;
  saveReadingSnapshot(text); // remember this session for later review
}

// ---- pure painters (shared by live analysis and history replay) ----
function paintVocab(items, { interactive }) {
  const body = document.getElementById('reading-vocab-body');
  readingItems = items;
  readingArticleWords = items.map(it => it.term);
  document.getElementById('btn-reading-exercises').disabled = readingArticleWords.length === 0;
  if (items.length === 0) {
    body.innerHTML = '<div class="reading-empty">没有词库以外值得收录的生词短语 🎉</div>';
    document.getElementById('reading-list').innerHTML = '';
    document.getElementById('reading-vocab-toolbar').classList.add('hidden');
    return;
  }
  body.innerHTML = `<div class="reading-block-hint">${interactive ? `找到 ${items.length} 个生词短语，勾选后入库` : `本文生词短语 ${items.length} 个`}</div>`;
  document.getElementById('reading-list').innerHTML = items.map((it, i) => `
    <label class="reading-item">
      ${interactive ? `<input type="checkbox" class="reading-check" data-i="${i}" checked>` : ''}
      <span class="reading-word">${escapeHtml(it.term)}</span>
      <span class="reading-kind ${it.kind === 'phrase' ? 'kind-phrase' : 'kind-word'}">${it.kind === 'phrase' ? '短语' : '词'}</span>
      <span class="reading-pos">${escapeHtml(it.pos || '')}</span>
      <span class="reading-tr">${escapeHtml(it.translation || '')}</span>
    </label>`).join('');
  document.getElementById('reading-select-all').checked = true;
  document.getElementById('reading-vocab-toolbar').classList.toggle('hidden', !interactive);
}

function paintTranslation(rows) {
  const el = document.getElementById('reading-translation');
  readingTranslation = rows;
  if (rows.length === 0) { el.innerHTML = '<div class="reading-empty">未能生成翻译</div>'; return; }
  el.innerHTML =
    (rows.length > 1
      ? '<div class="reading-sentence-actions"><button class="btn-secondary btn-sm" data-save-sentence="all">📥 全部收藏为句子</button></div>'
      : '') +
    rows.map((r, i) => `
    <div class="reading-sentence">
      <div class="rs-en">
        <span>${escapeHtml(r.en)}</span>
        <button class="btn-secondary btn-sm rs-save" data-save-sentence="${i}">📥 收藏句子</button>
      </div>
      <div class="rs-zh">${escapeHtml(r.zh || '')}</div>
    </div>`).join('');
}

document.getElementById('reading-translation').addEventListener('click', async e => {
  const btn = e.target.closest('[data-save-sentence]');
  if (!btn || btn.disabled) return;
  const which = btn.dataset.saveSentence;
  const indexes = which === 'all'
    ? readingTranslation.map((_, index) => index)
    : [parseInt(which)];
  const sentences = indexes
    .map(index => readingTranslation[index])
    .filter(row => row?.en)
    .map(row => ({ text: row.en, translation: row.zh || '', source: 'reading' }));
  if (!sentences.length) return;

  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = '收藏中…';
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'SAVE_SENTENCES', sentences });
    if (!resp?.ok) throw new Error(resp?.error || '收藏失败');
    if (which === 'all') {
      document.querySelectorAll('#reading-translation [data-save-sentence]')
        .forEach(button => {
          button.disabled = true;
          button.textContent = '已收藏 ✓';
        });
    } else {
      btn.textContent = '已收藏 ✓';
    }
    refreshSentenceLibrary();
  } catch (err) {
    btn.disabled = false;
    btn.textContent = old;
    alert(`句子收藏失败：${err.message}`);
  }
});

function paintGrammar(points) {
  const el = document.getElementById('reading-grammar');
  readingGrammar = points;
  if (points.length === 0) { el.innerHTML = '<div class="reading-empty">未能提取语法点</div>'; return; }
  // 入库 buttons work for live analysis AND history replay (data is all local)
  el.innerHTML =
    (points.length > 1
      ? '<div class="rgp-actions"><button class="btn-secondary btn-sm" data-save-grammar="all">📥 全部入库</button></div>'
      : '') +
    points.map((p, i) => `
    <div class="reading-grammar-point">
      <div class="rgp-title"><span>${escapeHtml(p.point || '')}</span>
        <button class="btn-secondary btn-sm rgp-save" data-save-grammar="${i}">📥 入库</button></div>
      <div class="rgp-desc">${escapeHtml(p.explanation || '')}</div>
      ${p.example ? `<div class="rgp-example">${escapeHtml(p.example)}</div>` : ''}
    </div>`).join('');
}

// Delegated: one listener survives every repaint of the grammar block
document.getElementById('reading-grammar').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-save-grammar]');
  if (!btn || btn.disabled) return;
  const which = btn.dataset.saveGrammar;
  const targets = which === 'all' ? readingGrammar.map((_, i) => i) : [parseInt(which)];
  const points = targets.map(i => readingGrammar[i])
    .filter(p => p && p.point)
    .map(p => ({
      point: p.point,
      topic: p.topic || 'other',
      explanation: p.explanation || '',
      examples: p.example ? [{ en: p.example }] : [],
      source: 'reading'
    }));
  if (points.length === 0) return;

  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = '保存中…';
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'SAVE_GRAMMAR_POINTS', points });
    if (!resp.ok) throw new Error(resp.error);
    const flip = (b) => { b.disabled = true; b.textContent = '已在库 ✓'; };
    if (which === 'all') {
      document.querySelectorAll('#reading-grammar [data-save-grammar]').forEach(flip);
    } else {
      flip(btn);
    }
  } catch (err) {
    btn.disabled = false;
    btn.textContent = orig;
    alert('入库失败：' + err.message);
  }
});

async function renderVocabBlock(text, known) {
  const body = document.getElementById('reading-vocab-body');
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'ANALYZE_ARTICLE', passage: text.slice(0, 12000) });
    if (!resp.ok) throw new Error(resp.error || '分析失败');
    const sentences = splitSentences(text);
    const items = (resp.data || [])
      .filter(it => it.term && !known.has(String(it.term).toLowerCase()))
      .map(it => ({ ...it, context: findContext(sentences, it.term) }));
    paintVocab(items, { interactive: true });
  } catch (e) {
    body.innerHTML = `<div class="reading-empty">生词分析失败：${escapeHtml(e.message)}</div>`;
  }
}

async function renderTranslationBlock(text) {
  const el = document.getElementById('reading-translation');
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'TRANSLATE_ARTICLE', passage: text.slice(0, 12000) });
    if (!resp.ok) throw new Error(resp.error || '翻译失败');
    paintTranslation(resp.data || []);
  } catch (e) {
    el.innerHTML = `<div class="reading-empty">翻译失败：${escapeHtml(e.message)}</div>`;
  }
}

async function renderGrammarBlock(text) {
  const el = document.getElementById('reading-grammar');
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'ANALYZE_ARTICLE_GRAMMAR', passage: text.slice(0, 12000) });
    if (!resp.ok) throw new Error(resp.error || '语法分析失败');
    paintGrammar(resp.data || []);
  } catch (e) {
    el.innerHTML = `<div class="reading-empty">语法分析失败：${escapeHtml(e.message)}</div>`;
  }
}

// ---- saved close-reading sessions (chrome.storage.local, newest first) ----
const READING_HISTORY_MAX = 10;

async function saveReadingSnapshot(text) {
  // only worth saving if at least one block produced something
  if (readingItems.length === 0 && readingTranslation.length === 0 && readingGrammar.length === 0) return;
  const title = text.trim().replace(/\s+/g, ' ').slice(0, 40);
  const entry = {
    title, text,
    items: readingItems, translation: readingTranslation, grammar: readingGrammar,
    at: Date.now()
  };
  try {
    const { readingHistory = [] } = await chrome.storage.local.get('readingHistory');
    const next = [entry, ...readingHistory.filter(h => h.text !== text)].slice(0, READING_HISTORY_MAX);
    await chrome.storage.local.set({ readingHistory: next });
    refreshReadingHistoryOptions(next);
  } catch {}
}

async function refreshReadingHistoryOptions(history) {
  const sel = document.getElementById('reading-history-select');
  if (!history) {
    try { ({ readingHistory: history = [] } = await chrome.storage.local.get('readingHistory')); }
    catch { history = []; }
  }
  if (!history.length) { sel.innerHTML = '<option value="">历史精读…</option>'; sel.classList.add('hidden'); return; }
  sel.innerHTML = '<option value="">历史精读…</option>' +
    history.map((h, i) => `<option value="${i}">${escapeHtml(h.title || '(无标题)')}</option>`).join('');
  sel.classList.remove('hidden');
}

document.getElementById('reading-history-select').addEventListener('change', async (e) => {
  const idx = e.target.value;
  if (idx === '') return;
  try {
    const { readingHistory = [] } = await chrome.storage.local.get('readingHistory');
    const h = readingHistory[idx];
    if (!h) return;
    document.getElementById('reading-input').value = h.text || '';
    document.getElementById('reading-results').classList.remove('hidden');
    // replay from saved data — no AI calls. Vocab is view-only (already handled).
    paintVocab(h.items || [], { interactive: false });
    paintTranslation(h.translation || []);
    paintGrammar(h.grammar || []);
    document.getElementById('reading-exercise-area').innerHTML = '';
    document.getElementById('reading-exercise-stats').classList.add('hidden');
    document.getElementById('reading-status').textContent = '已载入历史精读';
  } catch {}
});

document.getElementById('reading-select-all').addEventListener('change', (e) => {
  document.querySelectorAll('.reading-check').forEach(cb => { cb.checked = e.target.checked; });
});

document.getElementById('btn-save-article-words').addEventListener('click', async () => {
  const statusEl = document.getElementById('reading-status');
  const checked = [...document.querySelectorAll('.reading-check:checked')]
    .map(cb => readingItems[cb.dataset.i])
    .filter(Boolean);
  if (checked.length === 0) {
    statusEl.textContent = '请先勾选要入库的生词';
    return;
  }
  const tag = document.getElementById('reading-tag').value.trim();
  const btn = document.getElementById('btn-save-article-words');
  btn.disabled = true;
  statusEl.textContent = `正在入库 ${checked.length} 个生词短语…`;

  try {
    const words = checked.map(it => ({
      word: it.term,                 // phrases go into the word column too
      translation: it.translation || null,
      pos: it.pos || null,
      freq_rank: it.freq_rank || null,
      context: it.context || null,
      tags: tag || null
    }));
    // save fast (skipEnrich), then let the background queue fill in
    // phonetics/examples via the AI provider
    const resp = await chrome.runtime.sendMessage({ type: 'IMPORT_WORDS', words, skipEnrich: true });
    if (resp.ok) {
      celebrate();
      chrome.runtime.sendMessage({ type: 'ENRICH_WORDS' }).catch(() => {});
      statusEl.textContent = `入库完成：新增 ${resp.saved} 个`
        + (resp.skipped ? `，跳过已有 ${resp.skipped} 个` : '')
        + '，例句等数据正在后台补全';
      // keep the reading result visible; just clear the vocab checklist
      document.getElementById('reading-list').innerHTML = '';
      document.getElementById('reading-vocab-toolbar').classList.add('hidden');
      document.getElementById('reading-vocab-body').innerHTML = '<div class="reading-block-hint">已入库 ✓</div>';
    } else {
      statusEl.textContent = `入库失败：${resp.error}`;
    }
  } catch (e) {
    statusEl.textContent = `入库失败：${e.message}`;
  } finally {
    btn.disabled = false;
  }
});

// Generate practice questions from this article's vocabulary (reuses the
// grammar-card renderer/interaction wholesale).
const readingExerciseSession = createGrammarSession(document.getElementById('reading-exercise-stats'));
document.getElementById('btn-reading-exercises').addEventListener('click', async () => {
  const area = document.getElementById('reading-exercise-area');
  const btn = document.getElementById('btn-reading-exercises');
  if (readingArticleWords.length === 0) { area.innerHTML = '<div class="reading-empty">先分析出生词才能出题</div>'; return; }
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = '生成中…';
  area.innerHTML = '<div class="loading">AI 正在出题</div>';
  readingExerciseSession.reset();
  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'GENERATE_GRAMMAR', exerciseType: 'mixed', words: readingArticleWords
    });
    if (!resp.ok) throw new Error(resp.error || '生成失败');
    const exercises = (resp.data && resp.data.exercises) || [];
    if (exercises.length === 0) { area.innerHTML = '<div class="reading-empty">未能生成练习题，请重试</div>'; return; }
    area.innerHTML = exercises.map((ex, i) => renderGrammarCardHtml(ex, i, { numbered: true })).join('');
    exercises.forEach((ex, i) => bindGrammarCard(area, ex, i, readingExerciseSession, msg => alert(msg)));
  } catch (e) {
    area.innerHTML = `<div class="reading-empty">生成失败：${escapeHtml(e.message)}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});

// Init — the 今日 dashboard is the default tab
renderToday();
