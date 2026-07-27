// Shared UI logic for popup/popup.js and practice.js (ES module).
// Relies on the global speak() from lib/speech.js, which both pages load first.

import { computeNextReview, intervalPreview } from './srs.js';
import { getConfig } from './storage.js';
import { attachMiss } from './grammar-pool.js';
import { similarity } from './pronunciation.js';
import { dueWithinDays, recommendNewLimit, rankNewItems } from './adaptive-plan.js';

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
// Word detail + edit modal
// ============================================================
function ensureDetailStyles() {
  if (document.getElementById('vm-detail-styles')) return;
  const style = document.createElement('style');
  style.id = 'vm-detail-styles';
  style.textContent = `
    .vm-detail-overlay {
      position: fixed; inset: 0; z-index: 2147483000;
      background: rgba(0,0,0,0.35);
      display: flex; align-items: center; justify-content: center;
      padding: 16px;
    }
    .vm-detail {
      background: #fff; color: #333; border-radius: 12px;
      width: 100%; max-width: 440px; max-height: 88vh; overflow-y: auto;
      padding: 18px; box-shadow: 0 8px 30px rgba(0,0,0,0.25);
      font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    .vm-detail-head { display: flex; justify-content: space-between; align-items: flex-start; }
    .vm-detail-word { font-size: 22px; font-weight: 700; color: #222; }
    .vm-detail-phon { color: #888; font-size: 14px; margin-left: 8px; }
    .vm-detail-speak { border: none; background: none; cursor: pointer; font-size: 15px; margin-left: 6px; }
    .vm-detail-close { border: none; background: none; cursor: pointer; font-size: 22px; color: #999; line-height: 1; }
    .vm-detail-tags { margin: 8px 0; }
    .vm-detail-pos { display: inline-block; background: #e8f4fd; color: #4A90D9; padding: 2px 8px; border-radius: 4px; font-size: 12px; margin-right: 6px; }
    .vm-detail-badge { display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 12px; color: #fff; }
    .vm-detail-tr { font-size: 18px; font-weight: 600; margin: 6px 0; }
    .vm-detail-en { color: #666; font-size: 13px; font-style: italic; margin-bottom: 8px; }
    .vm-detail-examples { margin-top: 6px; }
    .vm-detail-context, .vm-detail-note {
      margin-top: 10px; padding: 8px 10px; background: #f7f9fc; border-radius: 6px;
      font-size: 13px; color: #555; line-height: 1.5;
    }
    .vm-detail-label { display: inline-block; color: #4A90D9; font-weight: 600; margin-right: 6px; }
    .vm-detail-field { display: flex; flex-direction: column; gap: 4px; margin-bottom: 12px; font-size: 13px; color: #555; }
    .vm-detail-field > span { font-weight: 600; }
    .vm-detail-field input, .vm-detail-field textarea {
      padding: 8px 10px; border: 1px solid #ddd; border-radius: 8px; font-size: 14px; font-family: inherit; width: 100%; box-sizing: border-box;
    }
    .vm-detail-field input:focus, .vm-detail-field textarea:focus { outline: none; border-color: #4A90D9; }
    .vm-ex-editor { display: flex; flex-direction: column; gap: 8px; }
    .vm-ex-row { display: flex; gap: 6px; align-items: center; }
    .vm-ex-row input { flex: 1; }
    .vm-ex-del { border: none; background: #f5f5f5; color: #666; border-radius: 6px; width: 28px; height: 28px; cursor: pointer; flex: none; }
    .vm-ex-add { margin-top: 8px; }
    .vm-detail-actions { display: flex; gap: 8px; margin-top: 16px; }
    .vm-detail-actions button { flex: 1; padding: 9px; border-radius: 8px; font-size: 14px; cursor: pointer; border: none; }
    .vm-tag-editor { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 6px; }
    .vm-tag-editor.vm-tag-ro { margin-top: 10px; margin-bottom: 0; }
    .vm-tag-chip { display: inline-flex; align-items: center; gap: 4px; background: #e8f4fd; color: #4A90D9; padding: 3px 4px 3px 9px; border-radius: 12px; font-size: 12px; }
    .vm-tag-ro .vm-tag-chip { padding: 3px 9px; }
    .vm-tag-del { border: none; background: none; color: #4A90D9; cursor: pointer; font-size: 14px; line-height: 1; padding: 0 3px; }
    .vm-tag-input { padding: 6px 10px; border: 1px solid #ddd; border-radius: 8px; font-size: 13px; width: 100%; box-sizing: border-box; }
    .vm-tag-input:focus { outline: none; border-color: #4A90D9; }
  `;
  document.head.appendChild(style);
}

// Modal to view a word's full detail and edit translation/meaning/pos/note/examples.
// onSaved fires after a successful save (caller usually reloads the list).
function openWordDetail(word, { onSaved, notify } = {}) {
  ensureDetailStyles();
  const overlay = document.createElement('div');
  overlay.className = 'vm-detail-overlay';
  document.body.appendChild(overlay);

  let editing = false;
  const onKey = (e) => { if (e.key === 'Escape') attemptClose(); };
  function close() {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
  }
  function attemptClose() {
    // guard against silently discarding unsaved edits
    if (editing && Object.keys(collectChanges()).length > 0 && !confirm('放弃未保存的修改？')) return;
    close();
  }
  document.addEventListener('keydown', onKey);
  // mousedown (not click) so drag-selecting inside an input and releasing on the
  // backdrop doesn't count as a backdrop click and close the modal
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) attemptClose(); });

  // Fields the user actually changed vs the loaded snapshot ('' → null). {} if none / not editing.
  function collectChanges() {
    const g = (sel) => overlay.querySelector(sel);
    if (!g('.vm-f-translation')) return {};
    const examples = [...overlay.querySelectorAll('.vm-ex-row')]
      .map(r => ({ en: r.querySelector('.vm-ex-en').value.trim(), zh: r.querySelector('.vm-ex-zh').value.trim() }))
      .filter(e => e.en);
    const norm = (v) => (v === '' ? null : v);
    const origOf = (v) => (v == null || v === '' ? null : v);
    const changed = {};
    const map = { translation: '.vm-f-translation', meaning_en: '.vm-f-meaning', pos: '.vm-f-pos', note: '.vm-f-note' };
    for (const [k, sel] of Object.entries(map)) {
      const cur = norm(g(sel).value.trim());
      if (cur !== origOf(word[k])) changed[k] = cur;
    }
    const origEx = Array.isArray(word.examples) ? word.examples : [];
    if (JSON.stringify(examples) !== JSON.stringify(origEx)) changed.examples = examples;
    const tags = [...overlay.querySelectorAll('.vm-tag-txt')].map(s => s.textContent);
    // include a typed-but-not-yet-Entered tag so it isn't lost on save
    const pending = overlay.querySelector('.vm-tag-input');
    if (pending && pending.value.trim()) {
      const v = pending.value.trim().replace(/[|%_,]/g, '').slice(0, 30);
      if (v && !tags.some(t => t.toLowerCase() === v.toLowerCase())) tags.push(v);
    }
    const origTags = Array.isArray(word.tags) ? word.tags : [];
    if (JSON.stringify(tags) !== JSON.stringify(origTags)) changed.tags = tags;
    return changed;
  }

  function exRow(e = {}) {
    return `<div class="vm-ex-row">
      <input class="vm-ex-en" placeholder="英文例句" value="${escapeHtml(e.en || '')}">
      <input class="vm-ex-zh" placeholder="中文翻译" value="${escapeHtml(e.zh || '')}">
      <button class="vm-ex-del" title="删除">×</button>
    </div>`;
  }

  function tagChip(t, removable) {
    return `<span class="vm-tag-chip"><span class="vm-tag-txt">${escapeHtml(t)}</span>${removable ? '<button class="vm-tag-del" title="移除">×</button>' : ''}</span>`;
  }

  function renderView() {
    editing = false;
    const mastery = ['不会', '模糊', '已掌握'][word.mastery || 0];
    overlay.innerHTML = `<div class="vm-detail" role="dialog" aria-modal="true">
      <div class="vm-detail-head">
        <div>
          <span class="vm-detail-word">${escapeHtml(word.word)}</span>
          <span class="vm-detail-phon">${escapeHtml(word.phonetic || '')}</span>
          <button class="vm-detail-speak" title="发音">🔊</button>
        </div>
        <button class="vm-detail-close" title="关闭">×</button>
      </div>
      <div class="vm-detail-tags">
        ${word.pos ? `<span class="vm-detail-pos">${escapeHtml(word.pos)}</span>` : ''}
        <span class="vm-detail-badge mastery-${word.mastery || 0}">${mastery}</span>
      </div>
      <div class="vm-detail-tr">${escapeHtml(word.translation || '')}</div>
      ${word.meaning_en ? `<div class="vm-detail-en">${escapeHtml(word.meaning_en)}</div>` : ''}
      ${enrichmentHtml(word)}
      ${word.examples && word.examples.length ? `<div class="vm-detail-examples">${examplesHtml(word.examples)}</div>` : ''}
      ${word.context ? `<div class="vm-detail-context"><span class="vm-detail-label">语境</span>${escapeHtml(word.context)}</div>` : ''}
      ${word.note ? `<div class="vm-detail-note"><span class="vm-detail-label">备注</span>${escapeHtml(word.note)}</div>` : ''}
      ${word.tags && word.tags.length ? `<div class="vm-tag-editor vm-tag-ro">${word.tags.map(t => tagChip(t, false)).join('')}</div>` : ''}
      <div class="vm-detail-actions">
        <button class="vm-detail-edit btn-primary">编辑</button>
        <button class="vm-detail-enrich btn-secondary">AI 补全</button>
        <button class="vm-detail-close2 btn-secondary">关闭</button>
      </div>
    </div>`;
    overlay.querySelector('.vm-detail-speak').addEventListener('click', () => speak(word.word));
    overlay.querySelectorAll('.btn-ex-speak').forEach(b =>
      b.addEventListener('click', () => speak(word.examples[b.dataset.ex].en)));
    overlay.querySelector('.vm-detail-close').addEventListener('click', attemptClose);
    overlay.querySelector('.vm-detail-close2').addEventListener('click', attemptClose);
    overlay.querySelector('.vm-detail-edit').addEventListener('click', renderEdit);
    overlay.querySelector('.vm-detail-enrich').addEventListener('click', async (e) => {
      const btn = e.target;
      btn.disabled = true;
      btn.textContent = '补全中…';
      try {
        const resp = await chrome.runtime.sendMessage({ type: 'ENRICH_ONE', word });
        if (resp.ok) {
          Object.assign(word, resp.data);
          onSaved?.();
          renderView(); // re-render with the fresh data
        } else {
          btn.disabled = false;
          btn.textContent = 'AI 补全';
          notify?.(resp.error || '补全失败');
        }
      } catch {
        btn.disabled = false;
        btn.textContent = 'AI 补全';
        notify?.('补全失败');
      }
    });
  }

  function renderEdit() {
    editing = true;
    const ex = Array.isArray(word.examples) ? word.examples : [];
    overlay.innerHTML = `<div class="vm-detail" role="dialog" aria-modal="true">
      <div class="vm-detail-head">
        <span class="vm-detail-word">${escapeHtml(word.word)}</span>
        <button class="vm-detail-close" title="关闭">×</button>
      </div>
      <label class="vm-detail-field"><span>翻译</span><input class="vm-f-translation" value="${escapeHtml(word.translation || '')}"></label>
      <label class="vm-detail-field"><span>英文释义</span><input class="vm-f-meaning" value="${escapeHtml(word.meaning_en || '')}"></label>
      <label class="vm-detail-field"><span>词性</span><input class="vm-f-pos" value="${escapeHtml(word.pos || '')}"></label>
      <label class="vm-detail-field"><span>个人备注</span><textarea class="vm-f-note" rows="2">${escapeHtml(word.note || '')}</textarea></label>
      <div class="vm-detail-field"><span>例句</span>
        <div class="vm-ex-editor">${ex.map(e => exRow(e)).join('')}</div>
        <button class="vm-ex-add btn-secondary btn-sm">+ 添加例句</button>
      </div>
      <div class="vm-detail-field"><span>标签</span>
        <div class="vm-tag-editor">${(word.tags || []).map(t => tagChip(t, true)).join('')}</div>
        <input class="vm-tag-input" placeholder="输入标签后回车添加" autocapitalize="off" autocomplete="off">
      </div>
      <div class="vm-detail-actions">
        <button class="vm-detail-save btn-primary">保存</button>
        <button class="vm-detail-cancel btn-secondary">取消</button>
      </div>
    </div>`;
    const editor = overlay.querySelector('.vm-ex-editor');
    const bindRemove = () => overlay.querySelectorAll('.vm-ex-del').forEach(b => {
      b.onclick = () => b.closest('.vm-ex-row').remove();
    });
    bindRemove();
    overlay.querySelector('.vm-ex-add').addEventListener('click', () => {
      editor.insertAdjacentHTML('beforeend', exRow());
      bindRemove();
    });

    // Tag editor: add on Enter (sanitized, case-insensitive dedup), remove via ×
    const tagEditor = overlay.querySelector('.vm-tag-editor');
    const tagInput = overlay.querySelector('.vm-tag-input');
    const bindTagDel = () => overlay.querySelectorAll('.vm-tag-del').forEach(b => {
      b.onclick = () => b.closest('.vm-tag-chip').remove();
    });
    bindTagDel();
    const addTag = () => {
      const v = tagInput.value.trim().replace(/[|%_,]/g, '').slice(0, 30);
      tagInput.value = '';
      if (!v) return;
      const existing = [...overlay.querySelectorAll('.vm-tag-txt')].map(s => s.textContent.toLowerCase());
      if (existing.includes(v.toLowerCase())) return;
      tagEditor.insertAdjacentHTML('beforeend', tagChip(v, true));
      bindTagDel();
    };
    tagInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addTag(); } });

    overlay.querySelector('.vm-detail-close').addEventListener('click', attemptClose);
    overlay.querySelector('.vm-detail-cancel').addEventListener('click', renderView);
    overlay.querySelector('.vm-detail-save').addEventListener('click', save);
  }

  async function save() {
    const fields = collectChanges();
    if (Object.keys(fields).length === 0) { close(); return; } // nothing changed
    const btn = overlay.querySelector('.vm-detail-save');
    btn.disabled = true;
    btn.textContent = '保存中...';
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'UPDATE_WORD', id: word.id, fields });
      if (resp.ok) {
        Object.assign(word, fields); // only the changed fields
        onSaved?.();
        close();
      } else {
        btn.disabled = false; btn.textContent = '保存';
        notify?.(resp.error || '保存失败');
      }
    } catch {
      btn.disabled = false; btn.textContent = '保存';
      notify?.('保存失败');
    }
  }

  renderView();
}

// Rebuild a tag-filter <select> from the distinct tags across `words`, preserving
// the current selection when still available. Call on unfiltered loads.
function refreshTagOptions(selectEl, words) {
  if (!selectEl) return;
  // dedup case-insensitively (tags filter via case-insensitive LIKE), keep first-seen casing
  const seen = new Map();
  for (const w of words) {
    for (const t of (Array.isArray(w.tags) ? w.tags : [])) {
      const k = t.toLowerCase();
      if (!seen.has(k)) seen.set(k, t);
    }
  }
  const tags = [...seen.values()].sort((a, b) => a.localeCompare(b));
  const cur = selectEl.value;
  selectEl.innerHTML = '<option value="">全部标签</option>' +
    tags.map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('');
  if ([...selectEl.options].some(o => o.value === cur)) selectEl.value = cur;
}

// ============================================================
// Word Library
// ============================================================
// bulk mode: rows get a checkbox bound to the caller's `selected` Set instead
// of opening the detail modal; the container fires 'vm-selection-change' so
// the page can update its action bar.
function renderWordList(words, container, { onChanged, notify, bulk = false, selected } = {}) {
  if (words.length === 0) {
    container.innerHTML = '<div class="empty-state">暂无单词</div>';
    return;
  }

  const masteryLabels = ['不会', '模糊', '已掌握'];
  container.innerHTML = words.map((w, i) => `
    <div class="word-item" data-index="${i}">
      ${bulk ? `<input type="checkbox" class="word-check" data-id="${escapeHtml(w.id)}"${selected?.has(w.id) ? ' checked' : ''}>` : ''}
      <div class="word-item-left">
        <div class="word-item-word">${escapeHtml(w.word)}</div>
        <div class="word-item-translation">${escapeHtml(w.translation || '')}</div>
      </div>
      <div class="word-item-right">
        <span class="mastery-badge mastery-${w.mastery || 0}">${masteryLabels[w.mastery || 0]}</span>
        ${bulk ? '' : `<button class="btn-delete-word" data-id="${escapeHtml(w.id)}" title="删除">×</button>`}
      </div>
    </div>
  `).join('');

  if (bulk && selected) {
    container.querySelectorAll('.word-check').forEach(cb => {
      cb.addEventListener('change', () => {
        if (cb.checked) selected.add(cb.dataset.id);
        else selected.delete(cb.dataset.id);
        container.dispatchEvent(new CustomEvent('vm-selection-change'));
      });
    });
  }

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
    item.addEventListener('click', (e) => {
      if (bulk) {
        if (e.target.classList.contains('word-check')) return; // native toggle
        const cb = item.querySelector('.word-check');
        if (cb) {
          cb.checked = !cb.checked;
          cb.dispatchEvent(new Event('change'));
        }
        return;
      }
      openWordDetail(words[item.dataset.index], { onSaved: onChanged, notify });
    });
  });
}

// ============================================================
// Due session (new/review split)
// ============================================================
// Compose today's due session: due REVIEW cards (sorted by due_date, capped by
// dailyReviewLimit) followed by NEW cards (never reviewed, oldest first, capped
// by the remaining dailyNewLimit quota reported by GET_DUE_COUNTS). The
// full-page coach may opt into adaptive=true: it can reduce (never raise) that
// quota from retention/backlog/7-day load and rank a bounded new-item pool by
// learning value. Popup and free-practice callers keep the stable legacy order.
async function fetchDueSession({ tag, adaptive = false } = {}) {
  const send = (options) => chrome.runtime.sendMessage({ type: 'GET_WORDS', options });
  const counts = await chrome.runtime.sendMessage({ type: 'GET_DUE_COUNTS' });
  if (!counts?.ok) throw new Error(counts?.error || '无法获取到期数量');

  const config = await getConfig();
  const rl = parseInt(config.dailyReviewLimit);
  const reviewCap = Number.isFinite(rl) && rl > 0 ? rl : Infinity;

  const base = tag ? { tag } : {};
  const revResp = await send({
    ...base, state: 'review', due: new Date().toISOString(),
    sort: 'due_date.asc', limit: 500
  });
  if (!revResp.ok) throw new Error(revResp.error || '加载失败');
  const reviews = revResp.data.slice(0, reviewCap);

  let adaptiveDecision = null;
  let newLimit = counts.news;
  if (adaptive && counts.news > 0) {
    const [futureResp, historyResp, sentenceResp] = await Promise.all([
      send({ ...base, state: 'review', sort: 'due_date.asc', limit: 5000 })
        .catch(() => ({ ok: false, data: [] })),
      chrome.runtime.sendMessage({ type: 'GET_REVIEW_HISTORY' })
        .catch(() => ({ ok: false, history: {} })),
      chrome.runtime.sendMessage({
        type: 'GET_SENTENCE_SKILLS',
        options: { limit: 1000 }
      }).catch(() => ({ ok: false, data: [] }))
    ]);
    const futureDue =
      (futureResp.ok ? dueWithinDays(futureResp.data, 7) : 0)
      + (sentenceResp.ok ? dueWithinDays(sentenceResp.data, 7) : 0);
    adaptiveDecision = recommendNewLimit({
      configuredRemaining: counts.news,
      availableNew: counts.newAvailable ?? counts.news,
      dueReviews: counts.reviews + (counts.grammarDue || 0) + (counts.sentenceDue || 0),
      reviewCap: Number.isFinite(reviewCap) ? reviewCap : null,
      history: historyResp?.ok ? historyResp.history : {},
      futureDue
    });
    newLimit = adaptiveDecision.limit;
  }

  let news = [];
  if (newLimit > 0) {
    const candidateLimit = adaptive
      ? Math.min(500, Math.max(100, newLimit * 10))
      : Math.min(newLimit, 500);
    const newResp = await send({
      ...base, state: 'new', sort: 'created_at.asc',
      limit: candidateLimit
    });
    if (newResp.ok) {
      const candidates = adaptive ? rankNewItems(newResp.data) : newResp.data;
      news = candidates.slice(0, newLimit);
    }
  }
  return {
    cards: [...reviews, ...news],
    reviewCount: reviews.length,
    newCount: news.length,
    adaptive: adaptiveDecision
  };
}

// ============================================================
// Celebration (session complete)
// ============================================================
// Short emoji burst; self-cleaning. Styled by .vm-celebrate in the page CSS.
function celebrate() {
  const host = document.createElement('div');
  host.className = 'vm-celebrate';
  const EMOJI = ['🎉', '✨', '🎊', '⭐', '💪'];
  for (let i = 0; i < 18; i++) {
    const s = document.createElement('span');
    s.textContent = EMOJI[i % EMOJI.length];
    s.style.left = `${5 + Math.random() * 90}%`;
    s.style.animationDelay = `${Math.random() * 0.3}s`;
    s.style.fontSize = `${14 + Math.random() * 14}px`;
    host.appendChild(s);
  }
  document.body.appendChild(host);
  setTimeout(() => host.remove(), 1600);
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
    // capture BEFORE computeNextReview stamps last_reviewed: a first-ever grade
    // consumes one unit of today's new-word quota
    const wasNew = !card.last_reviewed;
    const next = computeNextReview(g, card);
    Object.assign(card, next); // reflect new mastery/schedule locally
    reviewed.set(card.id, card);
    // correct drives the retention metric ("again" = failed to recall)
    chrome.runtime.sendMessage({ type: 'UPDATE_REVIEW', id: card.id, fields: next, isNew: wasNew, correct: g !== 'again' }).catch(() => {});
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
// 句子记词 (sentence-based word learning)
// ============================================================
// Learn a word in context: show its example sentence (target word highlighted)
// with the Chinese translation, and a fast 记住了/没记住 self-grade. Reuses the
// same SRS write path as flashcards (UPDATE_REVIEW, recognition-only so mastery
// caps at 学习中) plus the within-session re-test of forgotten cards.

// The sentence to memorize a word by: prefer a curated example (it carries a zh
// translation), else fall back to the capture context sentence (no translation).
function pickSentence(card) {
  // first example with a usable English sentence (an entry may carry only zh)
  const ex = Array.isArray(card.examples) ? card.examples.find(e => e && e.en) : null;
  if (ex) return { en: ex.en, zh: ex.zh || '' };
  if (card.context) return { en: card.context, zh: '' };
  return { en: '', zh: '' };
}

function renderSentenceCard(card, current, total) {
  const { en, zh } = pickSentence(card);
  document.getElementById('sen-current').textContent = current;
  document.getElementById('sen-total').textContent = total;
  document.getElementById('sen-sentence').innerHTML = highlightWord(en, card.word);
  document.getElementById('sen-sentence-zh').textContent = zh;
  document.getElementById('sen-word').textContent = card.word;
  document.getElementById('sen-phonetic').textContent = card.phonetic || '';
  document.getElementById('sen-pos').textContent = card.pos || '';
  document.getElementById('sen-translation').textContent = card.translation || '';
}

// A sentence-learning session. Mirrors createFlashcardSession's queue /
// again-requeue / finish logic, but shows a sentence card and grades with two
// buttons (记住了 → 'good', 没记住 → 'again'). produced stays false (reading a
// sentence isn't verified production), so a word can't pass 学习中 here — the
// same recognition-only cap as flashcards.
function createSentenceSession({ onComplete } = {}) {
  let queue = [];
  let index = 0;
  let total = 0;
  let running = false;
  const reviewed = new Map();
  const passed = new Set();

  const $ = (id) => document.getElementById(id);
  function interactive() {
    if (!running) return false;
    const panel = $('tab-sentence');
    return !panel || panel.classList.contains('active');
  }

  function render() {
    renderSentenceCard(queue[index], passed.size, total);
  }

  function advance() {
    if (!running) return;
    if (index < queue.length - 1) { index++; render(); }
    else finish();
  }

  function grade(g) {
    if (!running || !queue.length) return;
    const card = queue[index];
    const wasNew = !card.last_reviewed;
    const next = computeNextReview(g, card); // recognition-only (produced stays false)
    Object.assign(card, next);
    reviewed.set(card.id, card);
    chrome.runtime.sendMessage({ type: 'UPDATE_REVIEW', id: card.id, fields: next, isNew: wasNew, correct: g !== 'again' }).catch(() => {});
    if (g === 'again') {
      // forgotten word comes back a few cards later, same as flashcards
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
    $('sentence-area').classList.add('hidden');
    const cards = [...reviewed.values()];
    const mastered = cards.filter(c => (c.mastery || 0) === 2).length;
    onComplete?.({ reviewed: cards.length, mastered, learning: cards.length - mastered });
  }

  // Bind controls once (only practice.html hosts this mode)
  $('btn-sen-speak')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (queue.length) speak(pickSentence(queue[index]).en);
  });
  $('btn-sen-word-speak')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (queue.length) speak(queue[index].word);
  });
  document.querySelectorAll('#sentence-buttons .btn-grade').forEach(btn => {
    btn.addEventListener('click', () => grade(btn.dataset.grade));
  });
  document.addEventListener('keydown', (e) => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
    if (!interactive()) return;
    if (e.key === '1') grade('again');
    else if (e.key === '2' || e.key === ' ' || e.key === 'Enter') { e.preventDefault(); grade('good'); }
    else if (e.key === 'p' || e.key === 'P') { if (queue.length) speak(pickSentence(queue[index]).en); }
    else if (e.key === 'w' || e.key === 'W') { if (queue.length) speak(queue[index].word); }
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
// Sentence normalization for graded typed answers (改错题 in review mode)
function normSentence(s) {
  return String(s || '').toLowerCase().replace(/[.,!?;:'"''""]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// Today's due grammar points, oldest due first (session capped at 20)
async function fetchDueGrammarSession() {
  const resp = await chrome.runtime.sendMessage({
    type: 'GET_GRAMMAR_POINTS',
    options: { due: new Date().toISOString(), sort: 'due_date.asc', limit: 20 }
  });
  if (!resp.ok) throw new Error(resp.error || '加载失败');
  return { points: resp.data, total: resp.total };
}

// Each returned row is one due skill for a first-class sentence. The same
// sentence may therefore appear twice when reconstruction and dictation are
// both due, each carrying its own SRS fields.
async function fetchDueSentenceSession() {
  const resp = await chrome.runtime.sendMessage({
    type: 'GET_SENTENCE_SKILLS',
    options: { due: new Date().toISOString(), limit: 20 }
  });
  if (!resp.ok) throw new Error(resp.error || '加载失败');
  return { skills: resp.data, total: resp.total };
}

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

// mode: 'practice' (default, current behavior) | 'review' — review makes the
// correct type answerable (typed input, graded) instead of reveal-only.
function renderGrammarCardHtml(ex, index, { numbered = false, mode = 'practice' } = {}) {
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
      ${mode === 'review' ? `
      <textarea class="grammar-input" id="correct-input-${index}" placeholder="输入改正后的完整句子..."></textarea>
      <div class="grammar-submit-row">
        <button class="btn-primary btn-sm" id="btn-submit-correction-${index}">提交</button>
        <button class="btn-secondary btn-sm" id="btn-show-correction-${index}">不会，看答案</button>
      </div>` : `
      <button class="btn-secondary btn-sm" id="btn-show-correction-${index}">显示答案</button>`}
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

// opts.onResult(isCorrect, { type, explainEl }) fires once per graded exercise,
// at the same moments session.record does — hosts use it to persist outcomes
// (错题 capture, SRS grading). Existing callers pass nothing: zero change.
function bindGrammarCard(area, ex, index, session, notify, opts = {}) {
  const card = area.querySelector(`[data-exercise="${index}"]`);
  if (!card) return;
  const explainEl = card.querySelector(`#grammar-explain-${index}`);
  // At most one grade per card: the compose card has two buttons (查看参考答案 and
  // AI 评分, the latter async and self-re-enabling), and a peek-then-judge or a
  // double-click would otherwise report twice — corrupting the 错题本 / SRS.
  let reported = false;
  const report = (isCorrect) => {
    if (reported) return;
    reported = true;
    session.record(isCorrect);
    opts.onResult?.(isCorrect, { type: ex.type, explainEl });
  };

  if (ex.type === 'fill') {
    card.querySelectorAll('.option-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const isCorrect = btn.dataset.answer === ex.answer;
        card.querySelectorAll('.option-btn').forEach(b => {
          b.disabled = true;
          if (b.dataset.answer === ex.answer) b.classList.add('correct');
          if (b === btn && !isCorrect) b.classList.add('wrong');
        });
        report(isCorrect);
        explainEl.innerHTML = `${isCorrect ? '✓ 正确！' : '✗ 错误'}<br>${escapeHtml(ex.explanation || '')}`;
        explainEl.classList.remove('hidden');
      });
    });
  } else if (ex.type === 'correct') {
    card.querySelector(`#btn-show-correction-${index}`)?.addEventListener('click', (e) => {
      e.target.disabled = true;
      report(false);
      explainEl.innerHTML = `<div class="correct-answer">正确：${escapeHtml(ex.corrected)}</div>
        <div style="margin-top:6px;">${escapeHtml(ex.explanation || '')}</div>`;
      explainEl.classList.remove('hidden');
    });
    // review mode: grade the typed correction. Similarity alone can't
    // discriminate (the erroneous sentence is already ~90% similar to the
    // corrected one), so also require being closer to the fix than to the error.
    card.querySelector(`#btn-submit-correction-${index}`)?.addEventListener('click', (e) => {
      const input = card.querySelector(`#correct-input-${index}`)?.value.trim();
      if (!input) { notify('请先输入改正后的句子'); return; }
      const simC = similarity(normSentence(input), normSentence(ex.corrected));
      const simE = similarity(normSentence(input), normSentence(ex.error_sentence));
      const pass = simC >= 0.85 && simC > simE;
      e.target.disabled = true;
      report(pass);
      explainEl.innerHTML = `${pass ? '✓ 正确！' : '✗ 不对'}
        <div class="correct-answer" style="margin-top:6px;">正确：${escapeHtml(ex.corrected)}</div>
        <div style="margin-top:6px;">${escapeHtml(ex.explanation || '')}</div>`;
      explainEl.classList.remove('hidden');
    });
  } else if (ex.type === 'compose') {
    card.querySelector(`#btn-show-sample-${index}`)?.addEventListener('click', (e) => {
      e.target.disabled = true;
      report(false);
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
          report(!!r.correct);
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

// Session-scoped capture of the free-practice grammar point, shared by the
// popup and practice hosts: an 入库 button on the point card, plus wrong-answer
// attachment (auto if the point is saved, one-tap offer if not).
function createGrammarCapture(notify) {
  let data = null; // the generated {grammar_point, topic, grammar_explanation}
  let row = null;  // library row once saved (or matched to an existing duplicate)

  async function save(missedEx) {
    const payload = {
      point: data.grammar_point,
      topic: data.topic || 'other',
      explanation: data.grammar_explanation || '',
      source: 'practice'
    };
    const resp = await chrome.runtime.sendMessage({ type: 'SAVE_GRAMMAR_POINTS', points: [payload] });
    if (!resp.ok) throw new Error(resp.error);
    row = (resp.data || []).find(r => (r.point || '').toLowerCase() === payload.point.toLowerCase())
      || (resp.data || [])[0] || null;
    if (row && missedEx) await pushMiss(missedEx);
    const main = document.querySelector('.grammar-save-point');
    if (main) { main.disabled = true; main.textContent = '已入库 ✓'; }
  }

  async function pushMiss(ex) {
    row.exercises = attachMiss(row.exercises, ex);
    await chrome.runtime.sendMessage({
      type: 'UPDATE_GRAMMAR_POINT', id: row.id, fields: { exercises: row.exercises }
    });
  }

  return {
    // Called after a successful generation: remember the data, add the 入库 button.
    arm(newData, pointEl) {
      data = newData;
      row = null;
      if (!newData?.grammar_point || !pointEl) return;
      const btn = document.createElement('button');
      btn.className = 'btn-secondary btn-sm grammar-save-point';
      btn.textContent = '📥 入库这个语法点';
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = '保存中…';
        try { await save(); }
        catch (e) {
          btn.disabled = false;
          btn.textContent = '📥 入库这个语法点';
          notify('入库失败：' + e.message);
        }
      });
      pointEl.appendChild(btn);
    },
    // Record a wrong answer as 错题 on the saved point — or offer a one-tap save.
    onMiss(ex, explainEl) {
      if (!data?.grammar_point) return;
      if (row) { pushMiss(ex).catch(() => {}); return; }
      if (!explainEl || explainEl.querySelector('.grammar-save-offer')) return;
      const btn = document.createElement('button');
      btn.className = 'btn-secondary btn-sm grammar-save-offer';
      btn.textContent = `📥 把「${data.grammar_point}」加入语法库（含本错题）`;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try { await save(ex); btn.textContent = '已入库 ✓'; }
        catch (e) {
          btn.disabled = false;
          notify('入库失败：' + e.message);
        }
      });
      explainEl.appendChild(btn);
    }
  };
}

export {
  escapeHtml, highlightWord, enrichmentHtml, examplesHtml, renderWordList, openWordDetail, refreshTagOptions,
  applyFlashcardMode, renderFlashcard, createFlashcardSession, createSentenceSession, fetchDueSession, celebrate,
  createGrammarSession, renderGrammarCardHtml, bindGrammarCard, createGrammarCapture,
  fetchDueGrammarSession, fetchDueSentenceSession
};
