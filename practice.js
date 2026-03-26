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
      renderWordList(libraryWords, listEl);
      statusEl.textContent = `共 ${response.total || libraryWords.length} 个单词`;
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
      if (!confirm('确定要删除这个单词吗？')) return;
      const resp = await chrome.runtime.sendMessage({ type: 'DELETE_WORD', id: btn.dataset.id });
      if (resp.ok) loadWordLibrary();
    });
  });

  container.querySelectorAll('.word-item').forEach(item => {
    item.addEventListener('click', () => {
      speak(words[item.dataset.index].word);
    });
  });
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
// Flashcard Practice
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
    document.getElementById('flashcard-empty').classList.remove('hidden');
    document.getElementById('flashcard-empty').innerHTML = '<p>无法加载单词</p>';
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

  speak(card.word);
}

document.getElementById('flashcard').addEventListener('click', (e) => {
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
    alert('恭喜！已完成所有卡片！');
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

// ============================================================
// Grammar Practice (Full-page version — shows all exercises)
// ============================================================
let grammarCorrect = 0;
let grammarAnswered = 0;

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
  document.getElementById('grammar-stats').classList.add('hidden');
  grammarCorrect = 0;
  grammarAnswered = 0;

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'GENERATE_GRAMMAR',
      exerciseType: type
    });

    if (!response.ok) {
      area.innerHTML = `<div class="empty-state">${response.error}</div>`;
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
    area.innerHTML = exercises.map((ex, i) => renderGrammarCard(ex, i)).join('');

    // Bind events for each exercise
    exercises.forEach((ex, i) => {
      if (ex.type === 'fill') {
        area.querySelectorAll(`[data-exercise="${i}"] .option-btn`).forEach(btn => {
          btn.addEventListener('click', () => handleFillAnswer(btn, ex, i));
        });
      } else if (ex.type === 'correct') {
        area.querySelector(`#btn-show-correction-${i}`)?.addEventListener('click', () => {
          showCorrectionAnswer(ex, i);
        });
      } else if (ex.type === 'compose') {
        area.querySelector(`#btn-show-sample-${i}`)?.addEventListener('click', () => {
          showComposeAnswer(ex, i);
        });
        area.querySelector(`#btn-ai-judge-${i}`)?.addEventListener('click', () => {
          judgeCompose(ex, i);
        });
      }
    });

    regenBtn.classList.remove('hidden');
  } catch (e) {
    area.innerHTML = `<div class="empty-state">生成失败：${e.message}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '生成练习';
  }
}

function renderGrammarCard(ex, index) {
  const typeLabels = { fill: '填空', correct: '改错', compose: '造句' };
  const badgeClass = { fill: 'badge-fill', correct: 'badge-correct', compose: 'badge-compose' };

  let html = `<div class="grammar-card" data-exercise="${index}">
    <div class="grammar-card-header">
      <span class="grammar-type-badge ${badgeClass[ex.type] || 'badge-fill'}">${typeLabels[ex.type] || ex.type}</span>
      <span class="grammar-card-number">第 ${index + 1} 题</span>
    </div>`;

  if (ex.type === 'fill') {
    html += `<div class="grammar-question">${escapeHtml(ex.question)}</div>
      <div class="grammar-options">
        ${(ex.options || []).map(opt =>
          `<button class="option-btn" data-answer="${escapeHtml(opt)}">${escapeHtml(opt)}</button>`
        ).join('')}
      </div>
      <div class="grammar-explanation hidden" id="grammar-explain-${index}"></div>`;
  } else if (ex.type === 'correct') {
    html += `<div class="grammar-question">找出并改正以下句子中的语法错误：</div>
      <div class="grammar-question" style="font-style:italic;color:#c62828;">${escapeHtml(ex.error_sentence)}</div>
      <button class="btn-secondary btn-sm" id="btn-show-correction-${index}">显示答案</button>
      <div class="grammar-explanation hidden" id="grammar-explain-${index}"></div>`;
  } else if (ex.type === 'compose') {
    html += `<div class="grammar-question">${escapeHtml(ex.prompt_cn)}</div>
      ${ex.grammar_hint ? `<div style="font-size:13px;color:#888;margin-bottom:10px;">提示：${escapeHtml(ex.grammar_hint)}</div>` : ''}
      ${ex.key_word ? `<div style="font-size:13px;color:#4A90D9;margin-bottom:10px;">必须使用单词：<strong>${escapeHtml(ex.key_word)}</strong></div>` : ''}
      <textarea class="grammar-input" id="compose-input-${index}" placeholder="在此输入你的英文句子..."></textarea>
      <div class="grammar-submit-row">
        <button class="btn-primary btn-sm" id="btn-show-sample-${index}">查看参考答案</button>
        <button class="btn-secondary btn-sm" id="btn-ai-judge-${index}">AI 评分</button>
      </div>
      <div class="grammar-explanation hidden" id="grammar-explain-${index}"></div>`;
  }

  html += '</div>';
  return html;
}

function handleFillAnswer(btn, ex, index) {
  const selected = btn.dataset.answer;
  const isCorrect = selected === ex.answer;
  const card = document.querySelector(`[data-exercise="${index}"]`);
  const buttons = card.querySelectorAll('.option-btn');

  buttons.forEach(b => {
    b.disabled = true;
    if (b.dataset.answer === ex.answer) b.classList.add('correct');
    if (b === btn && !isCorrect) b.classList.add('wrong');
  });

  grammarAnswered++;
  if (isCorrect) grammarCorrect++;

  const explainEl = document.getElementById(`grammar-explain-${index}`);
  explainEl.innerHTML = `${isCorrect ? '✓ 正确！' : '✗ 错误'}<br>${escapeHtml(ex.explanation || '')}`;
  explainEl.classList.remove('hidden');
  updateGrammarStats();
}

function showCorrectionAnswer(ex, index) {
  grammarAnswered++;
  const explainEl = document.getElementById(`grammar-explain-${index}`);
  explainEl.innerHTML = `<div class="correct-answer">正确：${escapeHtml(ex.corrected)}</div>
    <div style="margin-top:6px;">${escapeHtml(ex.explanation || '')}</div>`;
  explainEl.classList.remove('hidden');
  document.getElementById(`btn-show-correction-${index}`).disabled = true;
  updateGrammarStats();
}

function showComposeAnswer(ex, index) {
  grammarAnswered++;
  const explainEl = document.getElementById(`grammar-explain-${index}`);
  explainEl.innerHTML = `<div class="correct-answer">参考答案：${escapeHtml(ex.sample_answer)}</div>
    <div style="margin-top:6px;">${escapeHtml(ex.explanation || '')}</div>`;
  explainEl.classList.remove('hidden');
  updateGrammarStats();
}

async function judgeCompose(ex, index) {
  const input = document.getElementById(`compose-input-${index}`).value.trim();
  if (!input) { alert('请先输入句子'); return; }

  const btn = document.getElementById(`btn-ai-judge-${index}`);
  btn.disabled = true;
  btn.textContent = '评分中...';

  try {
    const requirement = `${ex.prompt_cn}${ex.grammar_hint ? ' (' + ex.grammar_hint + ')' : ''}${ex.key_word ? ' 使用单词: ' + ex.key_word : ''}`;
    const response = await chrome.runtime.sendMessage({
      type: 'JUDGE_SENTENCE',
      sentence: input,
      requirement
    });

    if (response.ok) {
      const r = response.data;
      grammarAnswered++;
      if (r.correct) grammarCorrect++;

      const explainEl = document.getElementById(`grammar-explain-${index}`);
      explainEl.innerHTML = `
        <div class="grammar-feedback ${r.correct ? 'good' : 'bad'}">
          <strong>${r.correct ? '✓ 正确' : '✗ 需要改进'} (${r.score}/5)</strong><br>
          ${escapeHtml(r.feedback)}
        </div>
        <div style="margin-top:8px;font-size:13px;color:#555;">${escapeHtml(r.suggestion)}</div>
        <div style="margin-top:8px;" class="correct-answer">参考答案：${escapeHtml(ex.sample_answer)}</div>`;
      explainEl.classList.remove('hidden');
      updateGrammarStats();
    }
  } catch (e) {
    alert('评分失败：' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'AI 评分';
  }
}

function updateGrammarStats() {
  if (grammarAnswered > 0) {
    const statsEl = document.getElementById('grammar-stats');
    statsEl.innerHTML = `<div class="score">${grammarCorrect}/${grammarAnswered}</div>
      <div class="score-label">正确率 ${Math.round(grammarCorrect / grammarAnswered * 100)}%</div>`;
    statsEl.classList.remove('hidden');
  }
}

// ============================================================
// Utilities
// ============================================================
function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// Init — load library on start
loadWordLibrary();
