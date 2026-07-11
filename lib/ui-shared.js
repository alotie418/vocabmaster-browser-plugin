// Shared UI logic for popup/popup.js and practice.js (ES module).
// Relies on the global speak() from lib/speech.js, which both pages load first.

import { computeNextReview, intervalPreview } from './srs.js';

function escapeHtml(str) {
  // Also escapes quotes so the result is safe inside HTML attributes
  // (e.g. data-answer="...")
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Wrap whole-word occurrences of `word` in a sentence with a highlight.
// Matches on the raw text (with word boundaries so "art" doesn't hit "started"),
// then escapes each segment separately so entities like & are never corrupted.
// Best-effort: inflected/punctuated words simply render without a highlight.
function highlightWord(sentence, word) {
  const w = (word || '').trim();
  if (!w) return escapeHtml(sentence);
  let re;
  try {
    re = new RegExp(`\\b(${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})\\b`, 'gi');
  } catch {
    return escapeHtml(sentence);
  }
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(sentence)) !== null) {
    out += escapeHtml(sentence.slice(last, m.index));
    out += `<mark class="ctx-hl">${escapeHtml(m[0])}</mark>`;
    last = m.index + m[0].length;
    if (m.index === re.lastIndex) re.lastIndex++; // guard against zero-width matches
  }
  return out + escapeHtml(sentence.slice(last));
}

// Enrichment rows (词根 / 近义 / 助记) from a word's Gemini data. Empty → ''.
function enrichmentHtml(data) {
  const syn = Array.isArray(data.synonyms) ? data.synonyms.filter(Boolean) : [];
  const rows = [];
  if (data.root) rows.push(`<div class="extra-row"><span class="extra-label">词根</span>${escapeHtml(data.root)}</div>`);
  if (syn.length) rows.push(`<div class="extra-row"><span class="extra-label">近义</span>${escapeHtml(syn.join('、'))}</div>`);
  if (data.mnemonic) rows.push(`<div class="extra-row"><span class="extra-label">助记</span>${escapeHtml(data.mnemonic)}</div>`);
  return rows.length ? `<div class="vocab-extra">${rows.join('')}</div>` : '';
}

// Example list with a per-sentence read-aloud button. Caller binds .btn-ex-speak.
function examplesHtml(examples) {
  if (!examples || !examples.length) return '';
  return examples.map((ex, i) => `
    <div class="example-item">
      <div class="example-en"><button class="btn-ex-speak" data-ex="${i}" title="朗读例句">🔊</button>${escapeHtml(ex.en)}</div>
      <div class="example-zh">${escapeHtml(ex.zh)}</div>
    </div>
  `).join('');
}

// ============================================================
// Word Library
// ============================================================
function renderWordList(words, container, { onChanged, notify } = {}) {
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
        <button class="btn-delete-word" data-id="${escapeHtml(w.id)}" title="删除">×</button>
      </div>
    </div>
  `).join('');

  container.querySelectorAll('.btn-delete-word').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm('确定要删除这个单词吗？')) return;
      const resp = await chrome.runtime.sendMessage({ type: 'DELETE_WORD', id: btn.dataset.id });
      if (resp.ok) onChanged?.();
      else notify?.('删除失败');
    });
  });

  container.querySelectorAll('.word-item').forEach(item => {
    item.addEventListener('click', () => {
      speak(words[item.dataset.index].word);
    });
  });
}

// ============================================================
// Flashcards
// ============================================================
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

function renderFlashcard(card, current, total) {
  document.getElementById('card-current').textContent = current;
  document.getElementById('card-total').textContent = total;
  document.getElementById('card-word').textContent = card.word;
  document.getElementById('card-phonetic').textContent = card.phonetic || '';
  document.getElementById('card-pos').textContent = card.pos || '';
  document.getElementById('card-translation').textContent = card.translation || '';
  document.getElementById('card-meaning').textContent = card.meaning_en || '';

  // Context sentence (where the word was first seen), with the word highlighted
  const ctxEl = document.getElementById('card-context');
  if (ctxEl) {
    if (card.context) {
      ctxEl.innerHTML = `<button class="btn-ctx-speak" title="朗读原句">🔊</button><span class="ctx-text">${highlightWord(card.context, card.word)}</span>`;
      ctxEl.classList.remove('hidden');
      ctxEl.querySelector('.btn-ctx-speak').addEventListener('click', (e) => {
        e.stopPropagation();
        speak(card.context);
      });
    } else {
      ctxEl.innerHTML = '';
      ctxEl.classList.add('hidden');
    }
  }

  // Enrichment (词根 / 近义 / 助记)
  const extraEl = document.getElementById('card-extra');
  if (extraEl) extraEl.innerHTML = enrichmentHtml(card);

  const examplesEl = document.getElementById('card-examples');
  examplesEl.innerHTML = examplesHtml(card.examples);
  examplesEl.querySelectorAll('.btn-ex-speak').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      speak(card.examples[btn.dataset.ex].en);
    });
  });

  document.getElementById('flashcard').classList.remove('flipped');

  // Auto-pronounce on new card
  speak(card.word);

  // Update the interval hint on each grade button for this card
  document.querySelectorAll('#review-buttons .btn-grade').forEach(btn => {
    const hint = btn.querySelector('.grade-hint');
    if (hint) hint.textContent = intervalPreview(btn.dataset.grade, card);
  });
}

const GRADES = ['again', 'hard', 'good', 'easy']; // keys 1-4

// A flashcard review session: owns the queue, current card, flip/navigation,
// SM-2 grading (persisted via UPDATE_REVIEW), and within-session re-test of
// forgotten cards. Both popup.html and practice.html expose the same element ids,
// so this binds all flashcard controls once.
function createFlashcardSession({ notify, onComplete } = {}) {
  let queue = [];
  let index = 0;
  let total = 0;            // distinct cards this session (progress denominator, fixed)
  let running = false;      // true only between start() and finish()
  const reviewed = new Map(); // id -> latest card state, for the completion summary
  const passed = new Set();   // ids graded non-"again" (progress numerator)

  const $ = (id) => document.getElementById(id);
  // A keystroke only counts when a session is live AND the flashcard tab is the
  // visible panel — otherwise switching tabs mid-session would still grade cards.
  function interactive() {
    if (!running) return false;
    const panel = $('tab-flashcard');
    return !panel || panel.classList.contains('active');
  }

  function render() {
    renderFlashcard(queue[index], passed.size, total);
  }

  function flip() {
    if (running) $('flashcard').classList.toggle('flipped');
  }

  function prev() {
    if (running && index > 0) { index--; render(); }
  }

  // advance without grading (nav arrow / next button)
  function advance() {
    if (!running) return;
    if (index < queue.length - 1) { index++; render(); }
    else finish();
  }

  function grade(g) {
    if (!running || !queue.length) return;
    const card = queue[index];
    const next = computeNextReview(g, card);
    Object.assign(card, next); // reflect new mastery/schedule locally
    reviewed.set(card.id, card);
    chrome.runtime.sendMessage({ type: 'UPDATE_REVIEW', id: card.id, fields: next }).catch(() => {});
    if (g === 'again') {
      // within-session re-test: a forgotten card comes back a few cards later
      passed.delete(card.id);
      queue.splice(Math.min(index + 3, queue.length), 0, card);
    } else {
      passed.add(card.id);
    }
    advance();
  }

  function finish() {
    if (!running) return;
    running = false;
    $('flashcard-area').classList.add('hidden'); // also stops keyboard/clicks
    const cards = [...reviewed.values()];
    const mastered = cards.filter(c => (c.mastery || 0) === 2).length;
    onComplete?.({ reviewed: cards.length, mastered, learning: cards.length - mastered });
  }

  // Bind controls once (ids are identical across popup.html / practice.html)
  $('flashcard').addEventListener('click', (e) => {
    // clicking any button on the card (speak / example / context) shouldn't flip it
    if (e.target.closest('button')) return;
    flip();
  });
  $('btn-card-speak').addEventListener('click', (e) => {
    e.stopPropagation();
    if (queue.length) speak(queue[index].word);
  });
  $('btn-prev').addEventListener('click', prev);
  $('btn-next').addEventListener('click', advance);
  document.querySelectorAll('#review-buttons .btn-grade').forEach(btn => {
    btn.addEventListener('click', () => grade(btn.dataset.grade));
  });
  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    if (!interactive()) return;
    if (e.key === ' ') { e.preventDefault(); flip(); }
    else if (e.key === 'ArrowLeft') prev();
    else if (e.key === 'ArrowRight') advance();
    else if (e.key === 'p' || e.key === 'P') { if (queue.length) speak(queue[index].word); }
    else if (['1', '2', '3', '4'].includes(e.key)) grade(GRADES[+e.key - 1]);
  });

  return {
    start(cards) {
      queue = [...cards];
      index = 0;
      total = cards.length;
      running = true;
      reviewed.clear();
      passed.clear();
      render();
    }
  };
}

// ============================================================
// Grammar Exercises
// ============================================================
function createGrammarSession(statsEl) {
  let correct = 0;
  let answered = 0;
  return {
    reset() {
      correct = 0;
      answered = 0;
      statsEl.classList.add('hidden');
    },
    record(isCorrect) {
      answered++;
      if (isCorrect) correct++;
      statsEl.innerHTML = `<div class="score">${correct}/${answered}</div>
        <div class="score-label">正确率 ${Math.round(correct / answered * 100)}%</div>`;
      statsEl.classList.remove('hidden');
    }
  };
}

function renderGrammarCardHtml(ex, index, { numbered = false } = {}) {
  const typeLabels = { fill: '填空', correct: '改错', compose: '造句' };
  const badgeClass = { fill: 'badge-fill', correct: 'badge-correct', compose: 'badge-compose' };

  let html = `<div class="grammar-card" data-exercise="${index}">
    <div class="grammar-card-header">
      <span class="grammar-type-badge ${badgeClass[ex.type] || 'badge-fill'}">${typeLabels[ex.type] || escapeHtml(ex.type)}</span>
      ${numbered ? `<span class="grammar-card-number">第 ${index + 1} 题</span>` : ''}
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

  return html + '</div>';
}

function bindGrammarCard(area, ex, index, session, notify) {
  const card = area.querySelector(`[data-exercise="${index}"]`);
  if (!card) return;
  const explainEl = card.querySelector(`#grammar-explain-${index}`);

  if (ex.type === 'fill') {
    card.querySelectorAll('.option-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const isCorrect = btn.dataset.answer === ex.answer;
        card.querySelectorAll('.option-btn').forEach(b => {
          b.disabled = true;
          if (b.dataset.answer === ex.answer) b.classList.add('correct');
          if (b === btn && !isCorrect) b.classList.add('wrong');
        });
        session.record(isCorrect);
        explainEl.innerHTML = `${isCorrect ? '✓ 正确！' : '✗ 错误'}<br>${escapeHtml(ex.explanation || '')}`;
        explainEl.classList.remove('hidden');
      });
    });
  } else if (ex.type === 'correct') {
    card.querySelector(`#btn-show-correction-${index}`)?.addEventListener('click', (e) => {
      e.target.disabled = true;
      session.record(false);
      explainEl.innerHTML = `<div class="correct-answer">正确：${escapeHtml(ex.corrected)}</div>
        <div style="margin-top:6px;">${escapeHtml(ex.explanation || '')}</div>`;
      explainEl.classList.remove('hidden');
    });
  } else if (ex.type === 'compose') {
    card.querySelector(`#btn-show-sample-${index}`)?.addEventListener('click', (e) => {
      e.target.disabled = true;
      session.record(false);
      explainEl.innerHTML = `<div class="correct-answer">参考答案：${escapeHtml(ex.sample_answer)}</div>
        <div style="margin-top:6px;">${escapeHtml(ex.explanation || '')}</div>`;
      explainEl.classList.remove('hidden');
    });

    card.querySelector(`#btn-ai-judge-${index}`)?.addEventListener('click', async (e) => {
      const input = card.querySelector(`#compose-input-${index}`).value.trim();
      if (!input) { notify('请先输入句子'); return; }

      const btn = e.target;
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
          session.record(!!r.correct);
          explainEl.innerHTML = `
            <div class="grammar-feedback ${r.correct ? 'good' : 'bad'}">
              <strong>${r.correct ? '✓ 正确' : '✗ 需要改进'} (${Number(r.score) || 0}/5)</strong><br>
              ${escapeHtml(r.feedback)}
            </div>
            <div style="margin-top:8px;font-size:13px;color:#555;">${escapeHtml(r.suggestion)}</div>
            <div style="margin-top:8px;" class="correct-answer">参考答案：${escapeHtml(ex.sample_answer)}</div>`;
          explainEl.classList.remove('hidden');
        } else {
          notify(`评分失败：${response.error}`);
        }
      } catch (err) {
        notify('评分失败：' + err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'AI 评分';
      }
    });
  }
}

export {
  escapeHtml, enrichmentHtml, examplesHtml, renderWordList,
  applyFlashcardMode, renderFlashcard, createFlashcardSession,
  createGrammarSession, renderGrammarCardHtml, bindGrammarCard
};
