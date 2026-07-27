import { getConfig, saveConfig } from '../lib/storage.js';
import { AI_PRESETS } from '../lib/gemini.js';
import {
  escapeHtml, enrichmentHtml, examplesHtml, renderWordList, refreshTagOptions,
  applyFlashcardMode, createFlashcardSession, fetchDueSession, celebrate,
  createGrammarSession, renderGrammarCardHtml, bindGrammarCard, createGrammarCapture
} from '../lib/ui-shared.js';

// ============================================================
// Tab Switching
// ============================================================
document.querySelectorAll('.tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    tab.classList.add('active');
    document.getElementById(`tab-${tab.dataset.tab}`).classList.add('active');
    chrome.storage.local.set({ lastTab: tab.dataset.tab });

    if (tab.dataset.tab === 'library') { loadWordLibrary(); ensureTagOptions(); }
    if (tab.dataset.tab === 'flashcard') { updateDueCount(); ensureTagOptions(); }
  });
});

// Restore last active tab
chrome.storage.local.get('lastTab', ({ lastTab }) => {
  if (lastTab) {
    const tab = document.querySelector(`.tab[data-tab="${lastTab}"]`);
    if (tab) tab.click();
  }
});

// ============================================================
// Settings Tab
// ============================================================
const settingsFields = ['apiUrl', 'apiToken', 'geminiKey', 'userName', 'aiProvider', 'aiBaseUrl', 'aiModel', 'aiApiKey', 'selectionTrigger', 'highlightSaved', 'dailyReviewLimit', 'dailyNewLimit', 'theme', 'reviewReminder', 'reminderHour'];

// Show the fields the selected AI provider actually needs. The model name
// applies to every provider (gemini included — e.g. switch to gemini-2.5-pro).
function syncAIFields() {
  const p = document.getElementById('set-aiProvider').value;
  document.getElementById('row-geminiKey').classList.toggle('hidden', p !== 'gemini');
  document.getElementById('row-aiModel').classList.remove('hidden');
  ['aiBaseUrl', 'aiApiKey'].forEach(k => {
    document.getElementById(`row-${k}`).classList.toggle('hidden', p === 'gemini');
  });
  if (p === 'gemini' && !document.getElementById('set-aiModel').value.trim()) {
    document.getElementById('set-aiModel').value = AI_PRESETS.gemini.model;
  }
}

// Per-provider credential memory: each provider keeps its own endpoint/model/key
// so five configured providers survive switching back and forth. The flat
// aiBaseUrl/aiModel/aiApiKey config stays the ACTIVE provider's values — the
// service worker never needs to know about profiles. (geminiKey has its own
// field and is untouched by switching.)
let aiProfiles = {};
let lastProvider = null;

function captureProfile(provider) {
  if (!provider) return;
  aiProfiles[provider] = {
    base: document.getElementById('set-aiBaseUrl').value.trim(),
    model: document.getElementById('set-aiModel').value.trim(),
    key: document.getElementById('set-aiApiKey').value.trim()
  };
}

function applyProfile(provider) {
  const preset = AI_PRESETS[provider] || {};
  const prof = aiProfiles[provider] || {};
  document.getElementById('set-aiBaseUrl').value = prof.base || preset.base || '';
  document.getElementById('set-aiModel').value = prof.model || preset.model || '';
  document.getElementById('set-aiApiKey').value = prof.key || '';
}

document.getElementById('set-aiProvider').addEventListener('change', () => {
  const p = document.getElementById('set-aiProvider').value;
  captureProfile(lastProvider);  // remember what was typed for the previous one
  applyProfile(p);               // restore this provider's saved config (or preset)
  lastProvider = p;
  syncAIFields();
});

async function loadSettings() {
  const config = await getConfig();
  settingsFields.forEach(key => {
    const el = document.getElementById(`set-${key}`);
    if (el) el.value = config[key] || '';
  });
  const { aiProfiles: stored = {} } = await chrome.storage.sync.get('aiProfiles');
  aiProfiles = stored;
  lastProvider = document.getElementById('set-aiProvider').value || 'gemini';
  // the active flat config is the freshest copy of its provider's profile
  captureProfile(lastProvider);
  syncAIFields();
}

document.getElementById('btn-save-settings').addEventListener('click', async () => {
  const obj = {};
  settingsFields.forEach(key => {
    obj[key] = document.getElementById(`set-${key}`).value.trim();
  });

  // A non-preset endpoint needs a runtime host permission so the service
  // worker's fetch isn't CORS-blocked (presets ship in the manifest). Ask
  // first — permissions.request must run inside this click gesture.
  // Safari has no permissions API (site access is system-managed) — skip there.
  if (chrome.permissions && obj.aiProvider && obj.aiProvider !== 'gemini' && obj.aiBaseUrl) {
    try {
      const origin = new URL(obj.aiBaseUrl).origin + '/*';
      const granted = await chrome.permissions.contains({ origins: [origin] });
      if (!granted) {
        const ok = await chrome.permissions.request({ origins: [origin] });
        if (!ok) showToast('未授予接口域名权限，该模型可能无法访问');
      }
    } catch {
      showToast('接口地址格式不正确');
    }
  }

  await saveConfig(obj);
  // persist per-provider credential memory alongside the active config
  captureProfile(obj.aiProvider || 'gemini');
  await chrome.storage.sync.set({ aiProfiles });
  showToast('设置已保存');
});

document.getElementById('btn-test-connection').addEventListener('click', async () => {
  const statusEl = document.getElementById('connection-status');
  statusEl.classList.remove('hidden', 'success', 'error');
  statusEl.textContent = '正在测试...';

  try {
    const response = await chrome.runtime.sendMessage({ type: 'TEST_CONNECTION' });
    if (response.gemini && response.db) {
      statusEl.classList.add('success');
      statusEl.textContent = '✓ 全部连接成功！';
    } else {
      statusEl.classList.add('error');
      let msg = '';
      if (response.gemini) {
        msg += 'AI 模型: ✓ 正常\n';
      } else {
        msg += `AI 模型: ✗ ${response.geminiError || '失败'}\n`;
      }
      if (response.db) {
        msg += '数据库: ✓ 正常';
      } else {
        msg += `数据库: ✗ ${response.dbError || '失败'}`;
      }
      statusEl.style.whiteSpace = 'pre-line';
      statusEl.textContent = msg;
    }
  } catch (e) {
    statusEl.classList.add('error');
    statusEl.textContent = '✗ 无法连接到后台服务';
  }
});

// ============================================================
// Translate Tab
// ============================================================
let currentTranslation = null;

document.getElementById('btn-translate').addEventListener('click', translateWord);
document.getElementById('word-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') translateWord();
});

async function translateWord() {
  const word = document.getElementById('word-input').value.trim();
  if (!word) return;

  const context = document.getElementById('context-input').value.trim();
  const resultEl = document.getElementById('translate-result');
  resultEl.classList.remove('hidden');
  resultEl.innerHTML = '<div class="loading">正在翻译</div>';

  try {
    const response = await chrome.runtime.sendMessage({ type: 'TRANSLATE', word, context });
    if (response.ok) {
      currentTranslation = response.data;
      currentTranslation.context = context;
      renderTranslateResult(response.data, resultEl, !!response.saved);
      loadTranslateHistory(); // the SW just recorded this lookup
    } else {
      resultEl.innerHTML = `<div style="color:#c62828;padding:10px;">翻译失败：${escapeHtml(response.error)}</div>`;
    }
  } catch (e) {
    resultEl.innerHTML = '<div style="color:#c62828;padding:10px;">无法连接到后台服务</div>';
  }
}

// ---- recently looked-up words ----
async function loadTranslateHistory() {
  const wrap = document.getElementById('translate-history');
  const listEl = document.getElementById('history-list');
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_TRANSLATE_HISTORY' });
    const history = resp.ok ? resp.history : [];
    if (!history.length) { listEl.innerHTML = ''; wrap.classList.add('hidden'); return; }
    listEl.innerHTML = history.map((h, i) => `
      <button class="history-item" data-i="${i}">
        <span class="history-word">${escapeHtml(h.word)}</span>
        <span class="history-tr">${escapeHtml(h.translation || '')}</span>
      </button>`).join('');
    // click a past word → re-run the lookup (served from cache, no quota spent)
    listEl.querySelectorAll('.history-item').forEach(btn => {
      btn.addEventListener('click', () => {
        document.getElementById('word-input').value = history[btn.dataset.i].word;
        document.getElementById('context-input').value = '';
        translateWord();
      });
    });
    wrap.classList.remove('hidden');
  } catch {
    wrap.classList.add('hidden');
  }
}

document.getElementById('btn-clear-history').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'CLEAR_TRANSLATE_HISTORY' });
  loadTranslateHistory();
});

function renderTranslateResult(data, container, alreadySaved) {
  // freq_rank comes straight from Gemini output — coerce before inserting into HTML
  const freqRank = Number(data.freq_rank) || 0;
  const freqClass = freqRank && freqRank <= 3 ? 'freq-common' : freqRank && freqRank <= 6 ? 'freq-medium' : 'freq-rare';
  const exHtml = data.examples && data.examples.length
    ? `<div class="result-examples">${examplesHtml(data.examples)}</div>` : '';

  container.innerHTML = `
    <div>
      <span class="result-word">${escapeHtml(data.word)}</span>
      <span class="result-phonetic">${escapeHtml(data.phonetic || '')}</span>
    </div>
    <div>
      <span class="result-pos">${escapeHtml(data.pos || '')}</span>
      <span class="result-freq ${freqClass}">词频 ${freqRank || '?'}</span>
    </div>
    <div class="result-translation">${escapeHtml(data.translation)}</div>
    <div class="result-meaning">${escapeHtml(data.meaning_en || '')}</div>
    ${enrichmentHtml(data)}
    ${exHtml}
    <div class="result-actions">
      <button class="btn-save" id="btn-save-word"${alreadySaved ? ' disabled' : ''}>${alreadySaved ? '已在词库 ✓' : '保存'}</button>
      <button class="btn-speak" id="btn-speak-word">发音</button>
    </div>
  `;

  container.querySelectorAll('.btn-ex-speak').forEach(btn => {
    btn.addEventListener('click', () => speak(data.examples[btn.dataset.ex].en));
  });
  document.getElementById('btn-speak-word').addEventListener('click', () => speak(data.word));
  document.getElementById('btn-save-word').addEventListener('click', async () => {
    const btn = document.getElementById('btn-save-word');
    btn.disabled = true;
    btn.textContent = '保存中...';
    try {
      const response = await chrome.runtime.sendMessage({ type: 'SAVE_WORD', wordData: currentTranslation });
      if (response.ok) {
        btn.textContent = '已保存 ✓';
        if (response.offline) showToast('已离线保存，稍后自动同步');
      } else {
        btn.textContent = response.error || '保存失败';
        btn.disabled = false;
      }
    } catch {
      btn.textContent = '保存失败';
      btn.disabled = false;
    }
  });
}

// ============================================================
// Word Library Tab (paginated; supports bulk mode)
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
      refreshEnrichBar();
    } else {
      listEl.innerHTML = `<div class="empty-state">加载失败：${escapeHtml(response.error)}</div>`;
    }
  } catch {
    listEl.innerHTML = '<div class="empty-state">无法加载单词库</div>';
  }
}

function renderLibraryList() {
  renderWordList(libraryWords, document.getElementById('word-list'), {
    onChanged: afterLibraryChange, notify: showToast,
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
  if (bulkSelected.size === 0) { showToast('请先勾选单词'); return; }
  const tag = document.getElementById('bulk-tag-input').value.trim();
  if ((action === 'tag' || action === 'untag') && !tag) { showToast('请输入标签名'); return; }
  if (action === 'delete' && !confirm(`确定删除选中的 ${bulkSelected.size} 个单词？`)) return;
  if (action === 'reset' && !confirm(`确定把选中的 ${bulkSelected.size} 个单词重置为未学习？`)) return;
  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'BULK_WORDS', ids: [...bulkSelected], action, tag
    });
    if (resp.ok) {
      showToast(`已处理 ${resp.changed} 个单词`);
      bulkSelected.clear();
      afterLibraryChange();
    } else {
      showToast(resp.error || '操作失败');
    }
  } catch {
    showToast('操作失败');
  }
}
document.getElementById('btn-bulk-tag').addEventListener('click', () => runBulk('tag'));
document.getElementById('btn-bulk-untag').addEventListener('click', () => runBulk('untag'));
document.getElementById('btn-bulk-reset').addEventListener('click', () => runBulk('reset'));
document.getElementById('btn-bulk-delete').addEventListener('click', () => runBulk('delete'));

// ---- enrich bar：反映后台补全队列的实时状态 ----
async function refreshEnrichBar() {
  const enrichBar = document.getElementById('enrich-bar');
  const btn = document.getElementById('btn-enrich');
  try {
    const st = await chrome.runtime.sendMessage({ type: 'ENRICH_STATUS' });
    if (!st.ok) return;
    if (st.running) {
      document.getElementById('enrich-info').textContent = `后台补全中 ${st.state.done}/${st.state.total}`;
      btn.textContent = '停止补全';
      enrichBar.classList.remove('hidden');
    } else if (st.incomplete > 0) {
      document.getElementById('enrich-info').textContent = `${st.incomplete} 个单词缺少翻译数据`;
      btn.textContent = '补全数据';
      enrichBar.classList.remove('hidden');
    } else {
      enrichBar.classList.add('hidden');
    }
  } catch {}
}

// Populate all tag <select>s from a full word set
let tagOptionsLoaded = false;
function refreshAllTagOptions(words) {
  tagOptionsLoaded = true;
  refreshTagOptions(document.getElementById('library-filter-tag'), words);
  refreshTagOptions(document.getElementById('flashcard-tag'), words);
}
// Lazily fetch the full set once to fill tag dropdowns if the library tab wasn't opened
async function ensureTagOptions() {
  if (tagOptionsLoaded) return;
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_WORDS', options: { limit: 5000 } });
    if (resp.ok) refreshAllTagOptions(resp.data);
  } catch {}
}
// After an edit/delete (which can add/remove a tag), reload the list and rebuild the tag
// dropdowns from an unfiltered set even if a filter is currently active.
async function afterLibraryChange() {
  tagOptionsLoaded = false;
  await loadWordLibrary();  // refreshes tags itself when unfiltered
  ensureTagOptions();       // otherwise rebuilds from an unfiltered fetch
}

// Start/stop the background enrich queue (runs in the service worker via
// chrome.alarms — keeps going even after this popup closes)
document.getElementById('btn-enrich').addEventListener('click', async () => {
  const btn = document.getElementById('btn-enrich');
  try {
    const st = await chrome.runtime.sendMessage({ type: 'ENRICH_STATUS' });
    if (st.ok && st.running) {
      await chrome.runtime.sendMessage({ type: 'ENRICH_STOP' });
      showToast('已停止补全');
      refreshEnrichBar();
      return;
    }
    btn.disabled = true;
    const resp = await chrome.runtime.sendMessage({ type: 'ENRICH_WORDS' });
    btn.disabled = false;
    if (resp.ok) {
      showToast(resp.queued ? `已开始后台补全 ${resp.queued} 个单词` : '所有单词数据已完整');
    } else {
      showToast(`补全失败：${resp.error}`);
    }
    refreshEnrichBar();
  } catch {
    btn.disabled = false;
    showToast('补全失败');
  }
});

// Listen for enrich progress
chrome.runtime.onMessage.addListener((message) => {
  if (message.type !== 'ENRICH_PROGRESS') return;
  const progressEl = document.getElementById('enrich-progress');
  progressEl.classList.remove('hidden');
  if (message.done) {
    progressEl.textContent = message.skipped
      ? `补全结束，${message.skipped} 个单词多次失败已跳过`
      : '补全完成 ✓';
    refreshEnrichBar();
    loadWordLibrary();
  } else {
    progressEl.textContent = `正在补全 (${message.current}/${message.total})：${message.word || ''}`;
  }
});

let searchTimer;
document.getElementById('library-search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(loadWordLibrary, 300);
});

// ============================================================
// Flashcard Tab (spaced repetition)
// ============================================================
const flashSession = createFlashcardSession({
  notify: showToast,
  onComplete: ({ reviewed, mastered }) => {
    celebrate();
    showToast(`本轮复习 ${reviewed} 个 · 已掌握 ${mastered}`);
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
    showToast('无法加载单词');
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

// Fullscreen practice button
document.getElementById('btn-fullscreen').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('practice.html') });
});

// ============================================================
// Grammar Tab
// ============================================================
let grammarExercises = [];
let grammarIndex = 0;
const grammarSession = createGrammarSession(document.getElementById('grammar-stats'));
// 入库 button + 错题 capture for the generated point (shared factory with practice)
const grammarCapture = createGrammarCapture(showToast);

document.getElementById('btn-generate-grammar').addEventListener('click', generateGrammar);

async function generateGrammar() {
  const btn = document.getElementById('btn-generate-grammar');
  const area = document.getElementById('grammar-area');
  const type = document.getElementById('grammar-type').value;

  btn.disabled = true;
  btn.textContent = '生成中...';
  area.innerHTML = '<div class="loading">AI 正在出题</div>';
  document.getElementById('grammar-point').classList.add('hidden');
  document.getElementById('grammar-nav').classList.add('hidden');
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
    grammarExercises = data.exercises || [];
    grammarIndex = 0;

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

    if (grammarExercises.length > 0) {
      document.getElementById('grammar-nav').classList.remove('hidden');
      renderGrammarExercise();
    } else {
      area.innerHTML = '<div class="empty-state">未能生成练习题，请重试</div>';
    }
  } catch (e) {
    area.innerHTML = `<div class="empty-state">生成失败：${escapeHtml(e.message)}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '生成练习';
  }
}

function renderGrammarExercise() {
  const area = document.getElementById('grammar-area');
  const ex = grammarExercises[grammarIndex];
  if (!ex) return;

  document.getElementById('grammar-progress').textContent =
    `${grammarIndex + 1} / ${grammarExercises.length}`;

  area.innerHTML = renderGrammarCardHtml(ex, grammarIndex);
  bindGrammarCard(area, ex, grammarIndex, grammarSession, showToast, {
    onResult: (isCorrect, { explainEl }) => { if (!isCorrect) grammarCapture.onMiss(ex, explainEl); }
  });
}

document.getElementById('btn-grammar-prev').addEventListener('click', () => {
  if (grammarIndex > 0) { grammarIndex--; renderGrammarExercise(); }
});

document.getElementById('btn-grammar-next').addEventListener('click', () => {
  if (grammarIndex < grammarExercises.length - 1) { grammarIndex++; renderGrammarExercise(); }
});

// ============================================================
// CSV Export
// ============================================================
document.getElementById('btn-export-csv').addEventListener('click', async () => {
  try {
    const response = await chrome.runtime.sendMessage({
      type: 'GET_WORDS',
      options: { sort: 'created_at.desc', limit: 5000 }
    });
    if (!response.ok || response.data.length === 0) {
      showToast('没有可导出的单词');
      return;
    }

    const headers = ['word', 'phonetic', 'pos', 'translation', 'meaning_en', 'freq_rank', 'mastery', 'examples', 'tags', 'context', 'created_at'];
    const rows = response.data.map(w => headers.map(h => {
      let v = w[h];
      if (h === 'examples') v = v ? JSON.stringify(v) : '';
      else if (h === 'tags') v = Array.isArray(v) ? v.join(',') : '';
      return `"${String(v ?? '').replace(/"/g, '""')}"`;
    }).join(','));
    const csv = [headers.join(','), ...rows].join('\n');
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `vocabmaster_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('导出成功');
  } catch {
    showToast('导出失败');
  }
});

// ============================================================
// CSV Import
// ============================================================
const importBtn = document.getElementById('btn-import-csv');
importBtn.addEventListener('click', () => {
  document.getElementById('csv-file-input').click();
});

// Listen for import progress from service worker
chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'IMPORT_PROGRESS') {
    const statusEl = document.getElementById('connection-status');
    statusEl.classList.remove('hidden', 'success', 'error');
    statusEl.style.whiteSpace = 'normal';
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
      showToast('CSV 中没有找到有效的单词');
      return;
    }

    // Disable button during import
    importBtn.disabled = true;
    importBtn.textContent = '导入中...';

    const statusEl = document.getElementById('connection-status');
    const needsEnrich = words.some(w => !w.translation || !w.meaning_en);
    if (needsEnrich) {
      statusEl.classList.remove('hidden', 'success', 'error');
      statusEl.textContent = `准备翻译 ${words.length} 个单词（缺少翻译数据的会自动通过 AI 补全）...`;
    }

    const response = await chrome.runtime.sendMessage({ type: 'IMPORT_WORDS', words });

    importBtn.disabled = false;
    importBtn.textContent = '导入 CSV';

    if (response.ok) {
      let msg = `导入完成：${response.saved} 个新词`;
      if (response.skipped > 0) msg += `，${response.skipped} 个已存在跳过`;
      if (response.enriched > 0) msg += `，${response.enriched} 个已自动翻译`;
      statusEl.classList.remove('error');
      statusEl.classList.add('success');
      statusEl.textContent = msg;
      showToast(msg);
    } else {
      statusEl.classList.add('error');
      statusEl.textContent = `导入失败：${response.error}`;
    }
  } catch (err) {
    importBtn.disabled = false;
    importBtn.textContent = '导入 CSV';
    showToast('导入失败：文件格式错误');
  }
});

// ============================================================
// Clear Library
// ============================================================
document.getElementById('btn-clear-library').addEventListener('click', async () => {
  if (!confirm('确定要清空所有单词吗？此操作不可撤销！')) return;
  if (!confirm('再次确认：清空后所有单词数据将永久删除，是否继续？')) return;

  const btn = document.getElementById('btn-clear-library');
  btn.disabled = true;
  btn.textContent = '清空中...';

  try {
    const response = await chrome.runtime.sendMessage({ type: 'CLEAR_LIBRARY' });
    if (response.ok) {
      showToast('单词库已清空');
      loadWordLibrary();
    } else {
      showToast(`清空失败：${response.error}`);
    }
  } catch {
    showToast('清空失败');
  }

  btn.disabled = false;
  btn.textContent = '清空单词库';
});

// ============================================================
// Utilities
// ============================================================
function showToast(msg) {
  const existing = document.querySelector('.toast');
  if (existing) existing.remove();
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.textContent = msg;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 2000);
}

// Init
loadSettings();
loadTranslateHistory(); // translate tab is the default view
