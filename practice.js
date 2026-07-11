import {
  escapeHtml, renderWordList, refreshTagOptions,
  applyFlashcardMode, createFlashcardSession,
  createGrammarSession, renderGrammarCardHtml, bindGrammarCard
} from './lib/ui-shared.js';
import { computeNextReview } from './lib/srs.js';
import { buildChoiceQuestion, checkSpelling, quizzable } from './lib/quiz.js';
import { bestScore } from './lib/pronunciation.js';
import { getConfig } from './lib/storage.js';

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
    if (tab.dataset.tab === 'library') loadWordLibrary();
    if (tab.dataset.tab === 'flashcard') { updateDueCount(); ensureTagOptions(); }
    if (tab.dataset.tab === 'quiz') ensureTagOptions();
    if (tab.dataset.tab === 'pronounce') ensureTagOptions();
    if (tab.dataset.tab === 'stats') renderStats();
  });
});

// Populate all tag <select>s from a full word set
let tagOptionsLoaded = false;
function refreshAllTagOptions(words) {
  tagOptionsLoaded = true;
  refreshTagOptions(document.getElementById('library-filter-tag'), words);
  refreshTagOptions(document.getElementById('flashcard-tag'), words);
  refreshTagOptions(document.getElementById('quiz-tag'), words);
  refreshTagOptions(document.getElementById('pronounce-tag'), words);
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

// Persist each review's schedule and surface it to the daily counter/streak
function persistReview(word, grade) {
  const fields = computeNextReview(grade, word);
  Object.assign(word, fields);
  chrome.runtime.sendMessage({ type: 'UPDATE_REVIEW', id: word.id, fields }).catch(() => {});
}

// Cap a due session to the user's daily review limit ('0' = unlimited)
async function dailyLimit() {
  const n = parseInt((await getConfig()).dailyReviewLimit);
  return Number.isFinite(n) && n > 0 ? n : Infinity;
}

// ============================================================
// Word Library
// ============================================================
let libraryWords = [];

async function loadWordLibrary() {
  const listEl = document.getElementById('word-list');
  const statusEl = document.getElementById('library-status');
  const sort = document.getElementById('library-sort').value;
  const search = document.getElementById('library-search').value.trim();

  listEl.innerHTML = '<div class="loading">加载中</div>';

  const posFilter = document.getElementById('library-filter-pos').value;
  const freqFilter = document.getElementById('library-filter-freq').value;
  const tagFilter = document.getElementById('library-filter-tag').value;

  try {
    const options = { sort, search };
    if (posFilter) options.posFilter = posFilter;
    if (freqFilter) options.freqFilter = freqFilter;
    if (tagFilter) options.tag = tagFilter;
    const response = await chrome.runtime.sendMessage({
      type: 'GET_WORDS',
      options
    });
    if (response.ok) {
      libraryWords = response.data;
      renderWordList(libraryWords, listEl, { onChanged: afterLibraryChange, notify: msg => alert(msg) });
      statusEl.textContent = `共 ${response.total || libraryWords.length} 个单词`;
      if (!tagFilter && !posFilter && !freqFilter && !search) refreshAllTagOptions(libraryWords);
    } else {
      listEl.innerHTML = `<div class="empty-state">加载失败：${escapeHtml(response.error)}</div>`;
    }
  } catch {
    listEl.innerHTML = '<div class="empty-state">无法加载单词库</div>';
  }
}

document.getElementById('library-sort').addEventListener('change', loadWordLibrary);
document.getElementById('library-filter-pos').addEventListener('change', loadWordLibrary);
document.getElementById('library-filter-freq').addEventListener('change', loadWordLibrary);
document.getElementById('library-filter-tag').addEventListener('change', loadWordLibrary);

let searchTimer;
document.getElementById('library-search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(loadWordLibrary, 300);
});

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

  // 'due' pulls only words scheduled for today; other modes fetch all and reshape client-side
  const options = mode === 'due'
    ? { due: new Date().toISOString(), sort: 'due_date.asc', limit: 500 }
    : { sort: 'created_at.desc', limit: 500 };
  if (tag) options.tag = tag; // Worker filters by tag for every mode

  try {
    const response = await chrome.runtime.sendMessage({ type: 'GET_WORDS', options });
    if (!response.ok || response.data.length === 0) {
      area.classList.add('hidden');
      empty.classList.remove('hidden');
      empty.innerHTML = mode === 'due'
        ? '<p>今天没有到期需要复习的单词 🎉</p>'
        : '<p>单词库为空，请先添加一些单词</p>';
      return;
    }

    let cards = mode === 'due' ? response.data : applyFlashcardMode(response.data, mode);
    if (mode === 'due') cards = cards.slice(0, await dailyLimit()); // respect daily cap
    if (cards.length === 0) {
      area.classList.add('hidden');
      empty.classList.remove('hidden');
      empty.innerHTML = mode === 'difficult'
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
    const resp = await chrome.runtime.sendMessage({
      type: 'GET_WORDS',
      options: { due: new Date().toISOString(), limit: 1 }
    });
    if (resp.ok) {
      el.textContent = resp.total > 0 ? `今日待复习 ${resp.total} 个` : '今日已复习完 ✓';
    }
  } catch {}
}

// ============================================================
// Grammar Practice (Full-page version — shows all exercises)
// ============================================================
const grammarSession = createGrammarSession(document.getElementById('grammar-stats'));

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

    // Show grammar point
    if (data.grammar_point) {
      const pointEl = document.getElementById('grammar-point');
      pointEl.innerHTML = `
        <div class="grammar-point-title">${escapeHtml(data.grammar_point)}</div>
        <div class="grammar-point-desc">${escapeHtml(data.grammar_explanation || '')}</div>
      `;
      pointEl.classList.remove('hidden');
    }

    if (exercises.length === 0) {
      area.innerHTML = '<div class="empty-state">未能生成练习题，请重试</div>';
      return;
    }

    // Render all exercises at once
    area.innerHTML = exercises.map((ex, i) => renderGrammarCardHtml(ex, i, { numbered: true })).join('');
    exercises.forEach((ex, i) => bindGrammarCard(area, ex, i, grammarSession, msg => alert(msg)));

    regenBtn.classList.remove('hidden');
  } catch (e) {
    area.innerHTML = `<div class="empty-state">生成失败：${escapeHtml(e.message)}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '生成练习';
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
    // Fetch the (tag-scoped) library so distractors draw from the same set; the due
    // subset is derived client-side from each word's due_date.
    const options = { sort: 'created_at.desc', limit: 5000 };
    if (tag) options.tag = tag;
    const response = await chrome.runtime.sendMessage({ type: 'GET_WORDS', options });
    if (!response.ok) throw new Error(response.error || '加载失败');
    quizWords = response.data;

    let pool = quizzable(quizWords, mode);
    if (scope === 'due') {
      const now = new Date().toISOString();
      pool = pool
        .filter(w => w.due_date && w.due_date <= now)
        .sort((a, b) => (a.due_date || '').localeCompare(b.due_date || ''))
        .slice(0, await dailyLimit());
    }

    // multiple choice needs at least 4 words in the library for distractors
    if (mode !== 'spell' && quizWords.length < 4) {
      showQuizEmpty(area, empty, '<p>词库单词太少，选择题至少需要 4 个词</p>');
      return;
    }
    if (pool.length === 0) {
      showQuizEmpty(area, empty, scope === 'due'
        ? '<p>今天没有到期需要测验的单词 🎉</p>'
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

  if (mode === 'spell') {
    optionsEl.classList.add('hidden');
    optionsEl.innerHTML = '';
    spellEl.classList.remove('hidden');
    promptEl.innerHTML = '<button id="btn-quiz-replay" class="btn-quiz-replay" title="重听">🔊 点击听发音</button>';
    const input = document.getElementById('quiz-spell-input');
    input.value = '';
    input.disabled = false;
    document.getElementById('btn-quiz-submit').disabled = false;
    document.getElementById('btn-quiz-replay').addEventListener('click', () => speak(word.word));
    speak(word.word);
    input.focus();
  } else {
    spellEl.classList.add('hidden');
    optionsEl.classList.remove('hidden');
    const q = buildChoiceQuestion(word, quizWords, mode);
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
  finishQuizItem(word, checkSpelling(input.value, word), word.word);
}

// Grade the answer (correct → good, wrong → again), show feedback, reschedule.
function finishQuizItem(word, correct, answer) {
  if (correct) quizCorrect++;
  persistReview(word, correct ? 'good' : 'again');

  const fb = document.getElementById('quiz-feedback');
  fb.className = 'quiz-feedback ' + (correct ? 'good' : 'bad');
  fb.innerHTML = `
    <div class="quiz-verdict">${correct ? '✓ 正确' : '✗ 错误'}</div>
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
    empty.innerHTML = `<p>测验完成：${quizCorrect} / ${quizQueue.length} 正确（${pct}%）</p>`;
    updateDueCount();
  }
}

// ============================================================
// Stats (habit loop)
// ============================================================
async function renderStats() {
  const el = document.getElementById('stats-area');
  el.innerHTML = '<div class="loading">加载中</div>';
  try {
    const [wordsResp, daily] = await Promise.all([
      chrome.runtime.sendMessage({ type: 'GET_WORDS', options: { limit: 5000 } }),
      chrome.runtime.sendMessage({ type: 'GET_DAILY_STATS' })
    ]);
    if (!wordsResp.ok) throw new Error(wordsResp.error || '加载失败');

    const words = wordsResp.data;
    const total = wordsResp.total || words.length;
    const buckets = [0, 0, 0];
    words.forEach(w => { buckets[Math.min(2, Math.max(0, w.mastery || 0))]++; });
    const dueResp = await chrome.runtime.sendMessage({
      type: 'GET_WORDS', options: { due: new Date().toISOString(), limit: 1 }
    });
    const dueTotal = dueResp.ok ? dueResp.total : 0;
    const s = daily?.ok ? daily : { todayCount: 0, streak: 0 };
    // bars are over the words actually counted (≤5000 fetched), so they fill to 100%
    const counted = buckets[0] + buckets[1] + buckets[2];
    const pct = (n) => counted ? Math.round(n / counted * 100) : 0;

    el.innerHTML = `
      <div class="stats-grid">
        <div class="stat-tile"><div class="stat-num">${s.todayCount || 0}</div><div class="stat-label">今日复习</div></div>
        <div class="stat-tile"><div class="stat-num">${s.streak || 0}</div><div class="stat-label">连续打卡(天)</div></div>
        <div class="stat-tile"><div class="stat-num">${total}</div><div class="stat-label">总词数</div></div>
        <div class="stat-tile"><div class="stat-num">${dueTotal}</div><div class="stat-label">待复习</div></div>
      </div>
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
      </div>`;
  } catch (e) {
    el.innerHTML = `<div class="empty-state">无法加载统计：${escapeHtml(e.message)}</div>`;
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

// Review the current word once at most, then advance.
function reviewCurrentPron() {
  const w = pronQueue[pronIndex];
  if (w && !pronPersisted) { persistReview(w, 'good'); pronPersisted = true; }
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
  const scope = document.getElementById('pronounce-scope').value;
  const tag = document.getElementById('pronounce-tag').value;
  const area = document.getElementById('pronounce-area');
  const empty = document.getElementById('pronounce-empty');

  const options = scope === 'due'
    ? { due: new Date().toISOString(), sort: 'due_date.asc', limit: 500 }
    : { sort: 'created_at.desc', limit: 500 };
  if (tag) options.tag = tag;

  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_WORDS', options });
    if (!resp.ok) throw new Error(resp.error || '加载失败');
    let words = resp.data.filter(w => w.word);
    if (scope === 'due') words = words.slice(0, await dailyLimit());
    if (!words.length) {
      area.classList.add('hidden');
      empty.classList.remove('hidden');
      empty.innerHTML = scope === 'due'
        ? '<p>今天没有到期需要练习的单词 🎉</p>'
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
    selfrate.classList.add('hidden');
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

  rec.onresult = (e) => {
    got = true;
    const alts = [...e.results[0]].map(r => r.transcript);
    finishPron(w, bestScore(alts, w.word));
  };
  rec.onerror = (e) => {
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
    pronRec = null;
    if (!got && !pronDone && btn.textContent === '🎤 聆听中…') {
      btn.disabled = false;
      btn.textContent = '🎤 点击朗读';
    }
  };
  try { rec.start(); } catch { btn.disabled = false; btn.textContent = '🎤 点击朗读'; }
}

function stopPronRec() {
  if (pronRec) {
    try { pronRec.abort(); } catch {}
    pronRec = null;
  }
}

function finishPron(w, result) {
  if (pronDone) return;
  pronDone = true;
  // pass → schedule as reviewed; wrong → no SRS change (don't penalize mic/accent)
  if (result.pass) { persistReview(w, 'good'); pronPersisted = true; }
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
    empty.innerHTML = '<p>本轮发音练习完成 🎉</p>';
    updateDueCount();
  }
}

// Init — load library on start
loadWordLibrary();
