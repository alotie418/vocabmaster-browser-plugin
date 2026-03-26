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

    if (tab.dataset.tab === 'library') loadWordLibrary();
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
const settingsFields = ['supaUrl', 'supaKey', 'geminiKey', 'userName'];

async function loadSettings() {
  const config = await getConfig();
  settingsFields.forEach(key => {
    const el = document.getElementById(`set-${key}`);
    if (el) el.value = config[key] || '';
  });
}

document.getElementById('btn-save-settings').addEventListener('click', async () => {
  const obj = {};
  settingsFields.forEach(key => {
    obj[key] = document.getElementById(`set-${key}`).value.trim();
  });
  await saveConfig(obj);
  showToast('设置已保存');
});

document.getElementById('btn-test-connection').addEventListener('click', async () => {
  const statusEl = document.getElementById('connection-status');
  statusEl.classList.remove('hidden', 'success', 'error');
  statusEl.textContent = '正在测试...';

  try {
    const response = await chrome.runtime.sendMessage({ type: 'TEST_CONNECTION' });
    if (response.gemini && response.supabase) {
      statusEl.classList.add('success');
      statusEl.textContent = '✓ 全部连接成功！';
    } else {
      statusEl.classList.add('error');
      let msg = '';
      if (response.gemini) {
        msg += 'Gemini: ✓ 正常\n';
      } else {
        msg += `Gemini: ✗ ${response.geminiError || '失败'}\n`;
      }
      if (response.supabase) {
        msg += 'Supabase: ✓ 正常';
      } else {
        msg += `Supabase: ✗ ${response.supabaseError || '失败'}`;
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
      renderTranslateResult(response.data, resultEl);
    } else {
      resultEl.innerHTML = `<div style="color:#c62828;padding:10px;">翻译失败：${response.error}</div>`;
    }
  } catch (e) {
    resultEl.innerHTML = '<div style="color:#c62828;padding:10px;">无法连接到后台服务</div>';
  }
}

function renderTranslateResult(data, container) {
  const freqClass = data.freq_rank <= 3 ? 'freq-common' : data.freq_rank <= 6 ? 'freq-medium' : 'freq-rare';
  let examplesHtml = '';
  if (data.examples && data.examples.length > 0) {
    examplesHtml = '<div class="result-examples">' +
      data.examples.map(ex => `
        <div class="example-item">
          <div class="example-en">${escapeHtml(ex.en)}</div>
          <div class="example-zh">${escapeHtml(ex.zh)}</div>
        </div>
      `).join('') +
      '</div>';
  }

  container.innerHTML = `
    <div>
      <span class="result-word">${escapeHtml(data.word)}</span>
      <span class="result-phonetic">${escapeHtml(data.phonetic || '')}</span>
    </div>
    <div>
      <span class="result-pos">${escapeHtml(data.pos || '')}</span>
      <span class="result-freq ${freqClass}">词频 ${data.freq_rank || '?'}</span>
    </div>
    <div class="result-translation">${escapeHtml(data.translation)}</div>
    <div class="result-meaning">${escapeHtml(data.meaning_en || '')}</div>
    ${examplesHtml}
    <div class="result-actions">
      <button class="btn-save" id="btn-save-word">保存</button>
      <button class="btn-speak" id="btn-speak-word">发音</button>
    </div>
  `;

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
        btn.textContent = '保存失败';
        btn.disabled = false;
      }
    } catch {
      btn.textContent = '保存失败';
      btn.disabled = false;
    }
  });
}

// ============================================================
// Word Library Tab
// ============================================================
let libraryWords = [];

async function loadWordLibrary() {
  const listEl = document.getElementById('word-list');
  const statusEl = document.getElementById('library-status');
  const sort = document.getElementById('library-sort').value;
  const search = document.getElementById('library-search').value.trim();

  listEl.innerHTML = '<div class="loading">加载中</div>';

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'GET_WORDS',
      options: { sort, search, limit: 100 }
    });
    if (response.ok) {
      libraryWords = response.data;
      renderWordList(libraryWords, listEl);
      statusEl.textContent = `共 ${response.total || libraryWords.length} 个单词`;
      if (response.rlsWarning && libraryWords.length === 0) {
        listEl.innerHTML = `<div class="empty-state">
          <p>⚠️ 单词已保存但无法读取</p>
          <p style="font-size:12px;margin-top:8px;color:#666;">可能是 Supabase 行级安全 (RLS) 阻止了查询。<br>请在 Supabase SQL Editor 中执行：</p>
          <code style="display:block;background:#f0f0f0;padding:8px;border-radius:6px;font-size:11px;margin-top:8px;text-align:left;word-break:break-all;">ALTER TABLE vocab ENABLE ROW LEVEL SECURITY;<br>CREATE POLICY "Allow all with anon key" ON vocab FOR ALL USING (true) WITH CHECK (true);</code>
        </div>`;
      }
    } else {
      listEl.innerHTML = `<div class="empty-state">加载失败：${response.error}</div>`;
    }
  } catch {
    listEl.innerHTML = '<div class="empty-state">无法加载单词库</div>';
  }
}

function renderWordList(words, container) {
  if (words.length === 0) {
    container.innerHTML = '<div class="empty-state">暂无单词</div>';
    return;
  }

  const masteryLabels = ['不会', '模糊', '已掌握'];
  container.innerHTML = words.map((w, i) => `
    <div class="word-item" data-index="${i}">
      <div class="word-item-left">
        <div class="word-item-word">${escapeHtml(w.word)}</div>
        <div class="word-item-translation">${escapeHtml(w.translation || '')}</div>
      </div>
      <div class="word-item-right">
        <span class="mastery-badge mastery-${w.mastery || 0}">${masteryLabels[w.mastery || 0]}</span>
        <button class="btn-delete-word" data-id="${w.id}" title="删除">×</button>
      </div>
    </div>
  `).join('');

  container.querySelectorAll('.btn-delete-word').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = btn.dataset.id;
      if (!confirm('确定要删除这个单词吗？')) return;
      const resp = await chrome.runtime.sendMessage({ type: 'DELETE_WORD', id });
      if (resp.ok) loadWordLibrary();
      else showToast('删除失败');
    });
  });

  container.querySelectorAll('.word-item').forEach(item => {
    item.addEventListener('click', () => {
      const word = words[item.dataset.index];
      speak(word.word);
    });
  });
}

document.getElementById('library-sort').addEventListener('change', loadWordLibrary);

let searchTimer;
document.getElementById('library-search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(loadWordLibrary, 300);
});

// ============================================================
// Flashcard Tab
// ============================================================
let flashcards = [];
let cardIndex = 0;
let isFlipped = false;

document.getElementById('btn-start-practice').addEventListener('click', startPractice);

async function startPractice() {
  const mode = document.getElementById('flashcard-mode').value;
  const area = document.getElementById('flashcard-area');
  const empty = document.getElementById('flashcard-empty');

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'GET_WORDS',
      options: { sort: 'created_at.desc', limit: 500 }
    });

    if (!response.ok || response.data.length === 0) {
      area.classList.add('hidden');
      empty.classList.remove('hidden');
      if (response.rlsWarning) {
        empty.innerHTML = '<p>⚠️ 单词已保存但无法读取，请检查 Supabase RLS 策略（见设置说明）</p>';
      }
      return;
    }

    flashcards = applyFlashcardMode(response.data, mode);
    if (flashcards.length === 0) {
      area.classList.add('hidden');
      empty.classList.remove('hidden');
      return;
    }

    cardIndex = 0;
    isFlipped = false;
    area.classList.remove('hidden');
    empty.classList.add('hidden');
    renderCard();
  } catch {
    showToast('无法加载单词');
  }
}

function applyFlashcardMode(words, mode) {
  let result = [...words];
  switch (mode) {
    case 'shuffle':
      for (let i = result.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [result[i], result[j]] = [result[j], result[i]];
      }
      break;
    case 'recent':
      result.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
      result = result.slice(0, 30);
      break;
    case 'high-freq':
      result.sort((a, b) => (a.freq_rank || 10) - (b.freq_rank || 10));
      break;
    case 'difficult':
      result = result.filter(w => (w.mastery || 0) < 2);
      break;
  }
  return result;
}

function renderCard() {
  const card = flashcards[cardIndex];
  document.getElementById('card-current').textContent = cardIndex + 1;
  document.getElementById('card-total').textContent = flashcards.length;
  document.getElementById('card-word').textContent = card.word;
  document.getElementById('card-phonetic').textContent = card.phonetic || '';
  document.getElementById('card-pos').textContent = card.pos || '';
  document.getElementById('card-translation').textContent = card.translation || '';
  document.getElementById('card-meaning').textContent = card.meaning_en || '';

  const examplesEl = document.getElementById('card-examples');
  if (card.examples && card.examples.length > 0) {
    examplesEl.innerHTML = card.examples.map(ex => `
      <div class="example-en">${escapeHtml(ex.en)}</div>
      <div class="example-zh">${escapeHtml(ex.zh)}</div>
    `).join('');
  } else {
    examplesEl.innerHTML = '';
  }

  const flashcardEl = document.getElementById('flashcard');
  flashcardEl.classList.remove('flipped');
  isFlipped = false;

  // Auto-pronounce on new card
  speak(card.word);
}

document.getElementById('flashcard').addEventListener('click', (e) => {
  // Don't flip when clicking the speak button
  if (e.target.id === 'btn-card-speak') return;
  toggleFlip();
});
document.getElementById('btn-card-speak').addEventListener('click', (e) => {
  e.stopPropagation();
  if (flashcards.length > 0) speak(flashcards[cardIndex].word);
});
document.getElementById('btn-prev').addEventListener('click', prevCard);
document.getElementById('btn-next').addEventListener('click', nextCard);

document.querySelectorAll('.btn-mastery').forEach(btn => {
  btn.addEventListener('click', async () => {
    const mastery = parseInt(btn.dataset.mastery);
    const card = flashcards[cardIndex];
    chrome.runtime.sendMessage({ type: 'UPDATE_MASTERY', id: card.id, mastery });
    card.mastery = mastery;
    nextCard();
  });
});

function toggleFlip() {
  const el = document.getElementById('flashcard');
  el.classList.toggle('flipped');
  isFlipped = !isFlipped;
}

function prevCard() {
  if (cardIndex > 0) {
    cardIndex--;
    renderCard();
  }
}

function nextCard() {
  if (cardIndex < flashcards.length - 1) {
    cardIndex++;
    renderCard();
  } else {
    showToast('已完成所有卡片！');
  }
}

// Keyboard shortcuts
document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
  const flashcardArea = document.getElementById('flashcard-area');
  if (flashcardArea.classList.contains('hidden')) return;

  switch (e.key) {
    case ' ':
      e.preventDefault();
      toggleFlip();
      break;
    case 'ArrowLeft':
      prevCard();
      break;
    case 'ArrowRight':
      nextCard();
      break;
    case 'p':
    case 'P':
      if (flashcards.length > 0) speak(flashcards[cardIndex].word);
      break;
  }
});

// Fullscreen practice button
document.getElementById('btn-fullscreen').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('practice.html') });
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

    const headers = ['word', 'phonetic', 'pos', 'translation', 'meaning_en', 'freq_rank', 'mastery', 'created_at'];
    const rows = response.data.map(w => headers.map(h => `"${String(w[h] || '').replace(/"/g, '""')}"`).join(','));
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
document.getElementById('btn-import-csv').addEventListener('click', () => {
  document.getElementById('csv-file-input').click();
});

document.getElementById('csv-file-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  e.target.value = ''; // reset for re-import

  try {
    const text = await file.text();
    const words = parseCSV(text);
    if (words.length === 0) {
      showToast('CSV 中没有找到有效的单词');
      return;
    }

    showToast(`正在导入 ${words.length} 个单词...`);
    const response = await chrome.runtime.sendMessage({ type: 'IMPORT_WORDS', words });
    if (response.ok) {
      showToast(`导入完成：${response.saved} 个新词，${response.skipped} 个已存在跳过`);
    } else {
      showToast(`导入失败：${response.error}`);
    }
  } catch (err) {
    showToast('导入失败：文件格式错误');
  }
});

function parseCSV(text) {
  const lines = text.split('\n').map(l => l.trim()).filter(l => l);
  if (lines.length < 2) return [];

  // Parse header
  const headers = parseCSVRow(lines[0]).map(h => h.trim().toLowerCase());
  const wordIdx = headers.indexOf('word');
  if (wordIdx === -1) return [];

  const words = [];
  for (let i = 1; i < lines.length; i++) {
    const values = parseCSVRow(lines[i]);
    const obj = {};
    headers.forEach((h, idx) => {
      if (values[idx] !== undefined) obj[h] = values[idx];
    });
    if (obj.word && obj.word.trim()) {
      words.push(obj);
    }
  }
  return words;
}

function parseCSVRow(line) {
  const result = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        result.push(current);
        current = '';
      } else {
        current += ch;
      }
    }
  }
  result.push(current);
  return result;
}

// ============================================================
// Utilities
// ============================================================
function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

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
