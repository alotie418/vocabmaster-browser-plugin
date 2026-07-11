import {
  escapeHtml, renderWordList,
  applyFlashcardMode, createFlashcardSession,
  createGrammarSession, renderGrammarCardHtml, bindGrammarCard
} from './lib/ui-shared.js';

// ============================================================
// Tab Switching
// ============================================================
document.querySelectorAll('.tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    tab.classList.add('active');
    document.getElementById(`tab-${tab.dataset.tab}`).classList.add('active');

    if (tab.dataset.tab === 'library') loadWordLibrary();
    if (tab.dataset.tab === 'flashcard') updateDueCount();
  });
});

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

  try {
    const options = { sort, search };
    if (posFilter) options.posFilter = posFilter;
    if (freqFilter) options.freqFilter = freqFilter;
    const response = await chrome.runtime.sendMessage({
      type: 'GET_WORDS',
      options
    });
    if (response.ok) {
      libraryWords = response.data;
      renderWordList(libraryWords, listEl, { onChanged: loadWordLibrary, notify: msg => alert(msg) });
      statusEl.textContent = `共 ${response.total || libraryWords.length} 个单词`;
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
  const area = document.getElementById('flashcard-area');
  const empty = document.getElementById('flashcard-empty');

  // 'due' pulls only words scheduled for today; other modes fetch all and reshape client-side
  const options = mode === 'due'
    ? { due: new Date().toISOString(), sort: 'due_date.asc', limit: 500 }
    : { sort: 'created_at.desc', limit: 500 };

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

    const cards = mode === 'due' ? response.data : applyFlashcardMode(response.data, mode);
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

// Init — load library on start
loadWordLibrary();
