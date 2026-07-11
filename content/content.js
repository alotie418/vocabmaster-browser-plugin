// VocabMaster Content Script
// Injected into every page for text selection translation

(function () {
  const HOST_ID = 'vocabmaster-host';
  let currentHost = null;

  // ============================================================
  // Settings (chrome.storage.sync, live-updated)
  // ============================================================
  // selectionTrigger: 'auto' = translate on select, 'icon' = show a small
  // trigger button first, 'off' = selection translation disabled
  // highlightSaved: 'on' = underline saved (not-yet-mastered) words on the page
  // theme: 'system' | 'light' | 'dark' — the bubble self-resolves (closed Shadow DOM)
  const settings = { selectionTrigger: 'auto', highlightSaved: 'off', theme: 'system' };

  chrome.storage.sync.get({ selectionTrigger: 'auto', highlightSaved: 'off', theme: 'system' }, (v) => {
    settings.selectionTrigger = v.selectionTrigger || 'auto';
    settings.highlightSaved = v.highlightSaved || 'off';
    settings.theme = v.theme || 'system';
    if (settings.highlightSaved === 'on') initHighlight();
  });
  chrome.storage.onChanged.addListener((changes, ns) => {
    if (ns !== 'sync') return;
    if (changes.selectionTrigger) {
      settings.selectionTrigger = changes.selectionTrigger.newValue || 'auto';
    }
    if (changes.theme) settings.theme = changes.theme.newValue || 'system';
    if (changes.highlightSaved) {
      settings.highlightSaved = changes.highlightSaved.newValue || 'off';
      if (settings.highlightSaved === 'on') initHighlight();
      else teardownHighlight();
    }
  });

  // Resolve the bubble's dark/light appearance from the setting (+ OS for 'system')
  function isDarkTheme() {
    if (settings.theme === 'dark') return true;
    if (settings.theme === 'light') return false;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  // Check if extension context is still valid
  function isExtensionValid() {
    try {
      return !!chrome.runtime?.id;
    } catch {
      return false;
    }
  }

  // Safe wrapper for sendMessage
  function sendMessage(msg, callback) {
    if (!isExtensionValid()) {
      removeBubble();
      return;
    }
    try {
      chrome.runtime.sendMessage(msg, callback);
    } catch {
      removeBubble();
    }
  }

  // ============================================================
  // Selection Detection
  // ============================================================
  function isEditableTarget(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable;
  }

  // 'word' → vocabulary lookup card, 'sentence' → whole-sentence translation
  function classifySelection(text) {
    if (text.length <= 80 && /^[a-zA-Z][\w\s'-]{0,78}$/.test(text)) return 'word';
    // Longer mostly-ASCII selections get a sentence translation instead of silence
    const asciiRatio = (text.match(/[\x20-\x7E]/g) || []).length / text.length;
    if (text.length <= 300 && asciiRatio > 0.8 && /[a-zA-Z]{2}/.test(text)) return 'sentence';
    return null;
  }

  document.addEventListener('mouseup', (e) => {
    // Ignore clicks inside our own bubble
    if (currentHost && currentHost.contains(e.target)) return;
    if (settings.selectionTrigger === 'off') return;
    // Don't pop up while the user is editing text
    if (isEditableTarget(e.target)) return;

    // Small delay to let selection finalize
    setTimeout(() => {
      const selection = window.getSelection();
      const raw = selection?.toString().trim();
      if (!raw || selection.rangeCount === 0) return;

      // Strip wrapping punctuation so selecting “word.” or "word" still works
      const text = raw
        .replace(/^["'“”‘’`(\[{]+/, '')
        .replace(/["'“”‘’`)\]}.,!?;:]+$/, '')
        .trim();
      if (!text) return;

      const mode = classifySelection(text);
      if (!mode) return;

      const rect = selection.getRangeAt(0).getBoundingClientRect();
      const context = mode === 'word' ? extractContext(selection) : '';

      if (settings.selectionTrigger === 'icon') {
        showTriggerIcon(text, context, rect, mode);
      } else if (mode === 'word') {
        showBubble(text, context, rect);
      } else {
        showSentenceBubble(text, rect);
      }
    }, 10);
  });

  // Dismiss on Escape
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') removeBubble();
  });

  // Dismiss on click outside
  document.addEventListener('mousedown', (e) => {
    if (currentHost && !currentHost.contains(e.target)) {
      removeBubble();
    }
  });

  // Listen for notifications from service worker (context menu saves)
  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === 'SHOW_NOTIFICATION') {
      showNotification(message.message);
    }
  });

  // ============================================================
  // Context Extraction
  // ============================================================
  function extractContext(selection) {
    if (!selection.anchorNode) return '';
    let node = selection.anchorNode;
    // Walk up to find a block-level parent
    while (node && node !== document.body) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        const display = window.getComputedStyle(node).display;
        if (display === 'block' || display === 'flex' || node.tagName === 'P' ||
            node.tagName === 'DIV' || node.tagName === 'LI' || node.tagName === 'TD') {
          break;
        }
      }
      node = node.parentNode;
    }
    const text = (node || selection.anchorNode.parentElement)?.textContent || '';
    return text.substring(0, 300);
  }

  // ============================================================
  // Translation Bubble (Shadow DOM)
  // ============================================================
  // Creates the shadow host with a loading card; returns the bubble element
  function createBubble(headerText, selectionRect) {
    removeBubble();

    currentHost = document.createElement('div');
    currentHost.id = HOST_ID;
    currentHost.style.cssText = 'position:absolute;z-index:2147483647;';
    document.body.appendChild(currentHost);

    const shadow = currentHost.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = getBubbleStyles(isDarkTheme());
    shadow.appendChild(style);

    const bubble = document.createElement('div');
    bubble.className = 'vm-bubble';
    bubble.innerHTML = `
      <div class="vm-loading">
        <div class="vm-word-header">${escapeHtml(headerText)}</div>
        <div class="vm-spinner"></div>
        <div class="vm-loading-text">正在翻译...</div>
      </div>
    `;
    shadow.appendChild(bubble);

    positionBubble(currentHost, selectionRect);
    return bubble;
  }

  function renderBubbleError(bubble, headerText, message) {
    bubble.innerHTML = `
      <div class="vm-error">
        <div class="vm-word-header">${escapeHtml(headerText)}</div>
        <div>${escapeHtml(message)}</div>
        <button class="vm-btn vm-btn-close">关闭</button>
      </div>
    `;
    bubble.querySelector('.vm-btn-close').addEventListener('click', removeBubble);
  }

  function showBubble(word, context, selectionRect) {
    const bubble = createBubble(word, selectionRect);
    const host = currentHost;

    sendMessage({ type: 'TRANSLATE', word, context }, (response) => {
      if (chrome.runtime.lastError || !response) {
        renderBubbleError(bubble, word, '翻译失败，请检查设置');
        return;
      }
      if (!response.ok) {
        renderBubbleError(bubble, word, response.error);
        return;
      }

      const data = response.data;
      data.context = context;
      renderBubbleResult(bubble, data, !!response.saved);
      // Re-measure: the result card is taller than the loading card.
      // Skip if this bubble was already replaced by a newer one.
      if (currentHost === host) positionBubble(host, selectionRect);
    });
  }

  // ============================================================
  // Sentence Translation Bubble
  // ============================================================
  function showSentenceBubble(sentence, selectionRect) {
    const header = sentence.length > 40 ? sentence.slice(0, 40) + '…' : sentence;
    const bubble = createBubble(header, selectionRect);
    const host = currentHost;

    sendMessage({ type: 'TRANSLATE_SENTENCE', sentence }, (response) => {
      if (chrome.runtime.lastError || !response) {
        renderBubbleError(bubble, header, '翻译失败，请检查设置');
        return;
      }
      if (!response.ok) {
        renderBubbleError(bubble, header, response.error);
        return;
      }
      renderSentenceResult(bubble, sentence, response.data, selectionRect);
      if (currentHost === host) positionBubble(host, selectionRect);
    });
  }

  function renderSentenceResult(bubble, sentence, data, selectionRect) {
    const terms = Array.isArray(data.key_terms) ? data.key_terms.slice(0, 3) : [];
    const termsHtml = terms.length ? `
      <div class="vm-terms">
        <div class="vm-terms-title">重点词汇（点击查词）</div>
        ${terms.map(t => `
          <button class="vm-term" data-term="${escapeHtml(t.term)}">
            ${escapeHtml(t.term)}<span class="vm-term-zh">${escapeHtml(t.meaning)}</span>
          </button>
        `).join('')}
      </div>` : '';

    bubble.innerHTML = `
      <div class="vm-result">
        <div class="vm-sentence-en">${escapeHtml(sentence)}</div>
        <div class="vm-translation">${escapeHtml(data.translation)}</div>
        ${termsHtml}
        <div class="vm-actions">
          <button class="vm-btn vm-btn-speak">发音</button>
          <button class="vm-btn vm-btn-close">关闭</button>
        </div>
      </div>
    `;

    bubble.querySelector('.vm-btn-speak').addEventListener('click', () => speak(sentence));
    bubble.querySelector('.vm-btn-close').addEventListener('click', removeBubble);
    // Look up a highlighted term as a word, with the sentence as its context
    bubble.querySelectorAll('.vm-term').forEach(btn => {
      btn.addEventListener('click', () => {
        showBubble(btn.dataset.term, sentence.slice(0, 300), selectionRect);
      });
    });
  }

  // ============================================================
  // Trigger Icon (selectionTrigger === 'icon')
  // ============================================================
  function showTriggerIcon(text, context, rect, mode) {
    removeBubble();

    currentHost = document.createElement('div');
    currentHost.id = HOST_ID;
    currentHost.style.cssText = 'position:absolute;z-index:2147483647;';
    document.body.appendChild(currentHost);

    const shadow = currentHost.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = getBubbleStyles(isDarkTheme());
    shadow.appendChild(style);

    const icon = document.createElement('button');
    icon.className = 'vm-trigger';
    icon.textContent = '译';
    icon.title = 'VocabMaster 翻译';
    shadow.appendChild(icon);

    const left = Math.min(
      rect.right + 4 + window.scrollX,
      window.innerWidth + window.scrollX - 40
    );
    currentHost.style.top = `${rect.bottom + 6 + window.scrollY}px`;
    currentHost.style.left = `${left}px`;

    icon.addEventListener('click', (e) => {
      e.stopPropagation();
      if (mode === 'word') showBubble(text, context, rect);
      else showSentenceBubble(text, rect);
    });
  }

  function renderBubbleResult(bubble, data, alreadySaved) {
    // freq_rank comes straight from Gemini output — coerce before inserting into HTML
    const freqRank = Number(data.freq_rank) || 0;
    const freqClass = freqRank && freqRank <= 3 ? 'freq-common' : freqRank && freqRank <= 6 ? 'freq-medium' : 'freq-rare';

    let examplesHtml = '';
    if (data.examples && data.examples.length > 0) {
      examplesHtml = '<div class="vm-examples">' +
        data.examples.map((ex, i) => `
          <div class="vm-example">
            <div class="vm-example-en"><button class="vm-ex-speak" data-ex="${i}" title="朗读例句">🔊</button>${escapeHtml(ex.en)}</div>
            <div class="vm-example-zh">${escapeHtml(ex.zh)}</div>
          </div>
        `).join('') +
        '</div>';
    }

    // Enrichment (词根 / 近义 / 助记)
    const syn = Array.isArray(data.synonyms) ? data.synonyms.filter(Boolean) : [];
    const extraRows = [];
    if (data.root) extraRows.push(`<div class="vm-extra-row"><span class="vm-extra-label">词根</span>${escapeHtml(data.root)}</div>`);
    if (syn.length) extraRows.push(`<div class="vm-extra-row"><span class="vm-extra-label">近义</span>${escapeHtml(syn.join('、'))}</div>`);
    if (data.mnemonic) extraRows.push(`<div class="vm-extra-row"><span class="vm-extra-label">助记</span>${escapeHtml(data.mnemonic)}</div>`);
    const extraHtml = extraRows.length ? `<div class="vm-extra">${extraRows.join('')}</div>` : '';

    bubble.innerHTML = `
      <div class="vm-result">
        <div class="vm-header">
          <span class="vm-word">${escapeHtml(data.word)}</span>
          <span class="vm-phonetic">${escapeHtml(data.phonetic || '')}</span>
        </div>
        <div class="vm-tags">
          <span class="vm-pos">${escapeHtml(data.pos || '')}</span>
          <span class="vm-freq ${freqClass}">词频 ${freqRank || '?'}</span>
        </div>
        <div class="vm-translation">${escapeHtml(data.translation)}</div>
        <div class="vm-meaning">${escapeHtml(data.meaning_en || '')}</div>
        ${extraHtml}
        ${examplesHtml}
        <div class="vm-actions">
          <button class="vm-btn vm-btn-save${alreadySaved ? ' saved' : ''}"${alreadySaved ? ' disabled' : ''}>${alreadySaved ? '已在词库 ✓' : '保存'}</button>
          <button class="vm-btn vm-btn-speak">发音</button>
          <button class="vm-btn vm-btn-close">关闭</button>
        </div>
      </div>
    `;

    // Event handlers
    bubble.querySelector('.vm-btn-speak').addEventListener('click', () => {
      speak(data.word);
    });

    bubble.querySelectorAll('.vm-ex-speak').forEach(btn => {
      btn.addEventListener('click', () => speak(data.examples[btn.dataset.ex].en));
    });

    bubble.querySelector('.vm-btn-close').addEventListener('click', removeBubble);

    bubble.querySelector('.vm-btn-save').addEventListener('click', (e) => {
      const btn = e.target;
      btn.disabled = true;
      btn.textContent = '保存中...';

      sendMessage({ type: 'SAVE_WORD', wordData: data }, (resp) => {
        if (chrome.runtime.lastError || !resp || !resp.ok) {
          btn.textContent = resp?.error || '保存失败';
          btn.disabled = false;
          return;
        }
        btn.textContent = '已保存 ✓';
        btn.classList.add('saved');
        if (resp.offline) {
          showNotification('已离线保存，稍后自动同步');
        }
      });
    });
  }

  function positionBubble(host, rect) {
    const MARGIN = 8;
    const BUBBLE_WIDTH = 320;
    // Measure the rendered card so flipping uses the real height,
    // not a worst-case estimate (falls back before first layout)
    const height = host.offsetHeight || 400;

    let top = rect.bottom + MARGIN + window.scrollY;
    let left = rect.left + window.scrollX;

    // Flip above if below viewport
    if (rect.bottom + MARGIN + height > window.innerHeight) {
      const flipped = rect.top - height - MARGIN + window.scrollY;
      if (flipped >= window.scrollY) top = flipped;
    }

    // Clamp horizontal
    if (left + BUBBLE_WIDTH > window.innerWidth + window.scrollX - MARGIN) {
      left = window.innerWidth + window.scrollX - BUBBLE_WIDTH - MARGIN;
    }
    if (left < window.scrollX + MARGIN) {
      left = window.scrollX + MARGIN;
    }

    host.style.top = `${top}px`;
    host.style.left = `${left}px`;
  }

  function removeBubble() {
    if (currentHost) {
      currentHost.remove();
      currentHost = null;
    }
  }

  // ============================================================
  // Notification (for context menu saves)
  // ============================================================
  // Toast in the top-right corner; independent of (and doesn't dismiss) the bubble
  function showNotification(message) {
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:20px;right:20px;z-index:2147483647;';
    document.body.appendChild(host);

    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      .vm-notify {
        background: #333;
        color: #fff;
        padding: 12px 20px;
        border-radius: 8px;
        font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
        font-size: 14px;
        box-shadow: 0 4px 12px rgba(0,0,0,0.2);
        animation: slideIn 0.3s ease;
        max-width: 320px;
      }
      @keyframes slideIn {
        from { opacity: 0; transform: translateX(20px); }
        to { opacity: 1; transform: translateX(0); }
      }
    `;
    shadow.appendChild(style);

    const notify = document.createElement('div');
    notify.className = 'vm-notify';
    notify.textContent = message;
    shadow.appendChild(notify);

    setTimeout(() => host.remove(), 3000);
  }

  // ============================================================
  // Utilities
  // ============================================================
  function escapeHtml(str) {
    // Also escapes quotes so the result is safe inside HTML attributes
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function getBubbleStyles(dark) {
    return baseBubbleStyles() + (dark ? darkBubbleStyles() : '');
  }

  function baseBubbleStyles() {
    return `
      .vm-bubble {
        width: 320px;
        max-height: 400px;
        overflow-y: auto;
        background: #fff;
        border-radius: 12px;
        box-shadow: 0 4px 20px rgba(0,0,0,0.15);
        font-family: -apple-system, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif;
        font-size: 14px;
        color: #333;
        padding: 16px;
        animation: vmFadeIn 0.15s ease;
      }
      @keyframes vmFadeIn {
        from { opacity: 0; transform: scale(0.95); }
        to { opacity: 1; transform: scale(1); }
      }

      /* Loading */
      .vm-loading { text-align: center; padding: 10px 0; }
      .vm-spinner {
        width: 24px; height: 24px;
        border: 3px solid #eee;
        border-top-color: #4A90D9;
        border-radius: 50%;
        animation: vmSpin 0.8s linear infinite;
        margin: 12px auto;
      }
      @keyframes vmSpin { to { transform: rotate(360deg); } }
      .vm-loading-text { color: #888; font-size: 13px; }

      /* Error */
      .vm-error { text-align: center; color: #c62828; padding: 10px 0; }
      .vm-error div { margin-bottom: 8px; }

      /* Header */
      .vm-word-header { font-size: 20px; font-weight: 700; color: #222; }
      .vm-header { margin-bottom: 6px; }
      .vm-word { font-size: 22px; font-weight: 700; color: #222; }
      .vm-phonetic { color: #888; font-size: 14px; margin-left: 8px; }

      /* Tags */
      .vm-tags { margin-bottom: 8px; }
      .vm-pos {
        display: inline-block;
        background: #e8f4fd;
        color: #4A90D9;
        padding: 2px 8px;
        border-radius: 4px;
        font-size: 12px;
      }
      .vm-freq {
        display: inline-block;
        padding: 2px 8px;
        border-radius: 4px;
        font-size: 12px;
        margin-left: 6px;
        color: #fff;
        font-weight: 600;
      }
      .freq-common { background: #4CAF50; }
      .freq-medium { background: #FF9800; }
      .freq-rare { background: #f44336; }

      /* Content */
      .vm-translation { font-size: 18px; font-weight: 600; color: #333; margin-bottom: 4px; }
      .vm-meaning { color: #666; font-size: 13px; font-style: italic; margin-bottom: 8px; }

      /* Enrichment (词根/近义/助记) */
      .vm-extra { border-top: 1px solid #eee; padding-top: 8px; margin-top: 4px; }
      .vm-extra-row { font-size: 12px; color: #555; margin-bottom: 4px; line-height: 1.4; }
      .vm-extra-label {
        display: inline-block; min-width: 30px;
        color: #4A90D9; font-weight: 600; margin-right: 6px;
      }

      /* Examples */
      .vm-examples { border-top: 1px solid #eee; padding-top: 8px; margin-top: 4px; }
      .vm-example { margin-bottom: 6px; }
      .vm-example-en { color: #333; font-size: 13px; }
      .vm-example-zh { color: #888; font-size: 12px; margin-top: 1px; }
      .vm-ex-speak {
        border: none; background: none; cursor: pointer;
        font-size: 11px; padding: 0; margin-right: 4px; vertical-align: baseline;
      }

      /* Actions */
      .vm-actions { display: flex; gap: 6px; margin-top: 12px; }
      .vm-btn {
        flex: 1;
        padding: 7px 0;
        border: none;
        border-radius: 6px;
        font-size: 13px;
        cursor: pointer;
        transition: all 0.2s;
        font-family: inherit;
      }
      .vm-btn-save { background: #4CAF50; color: #fff; }
      .vm-btn-save:hover { background: #43A047; }
      .vm-btn-save:disabled { background: #a5d6a7; cursor: not-allowed; }
      .vm-btn-save.saved { background: #2e7d32; }
      .vm-btn-speak { background: #fff; color: #4A90D9; border: 1px solid #4A90D9; }
      .vm-btn-speak:hover { background: #f0f7ff; }
      .vm-btn-close { background: #f5f5f5; color: #666; }
      .vm-btn-close:hover { background: #eee; }

      /* Trigger icon (icon mode) */
      .vm-trigger {
        width: 28px; height: 28px;
        border: none;
        border-radius: 50%;
        background: #4A90D9;
        color: #fff;
        font-size: 13px;
        font-weight: 600;
        line-height: 28px;
        padding: 0;
        text-align: center;
        cursor: pointer;
        box-shadow: 0 2px 8px rgba(0,0,0,0.25);
        font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
      }
      .vm-trigger:hover { background: #3A7BC0; }

      /* Sentence translation */
      .vm-sentence-en {
        color: #555;
        font-size: 13px;
        font-style: italic;
        margin-bottom: 8px;
        max-height: 90px;
        overflow-y: auto;
      }

      /* Key terms in sentence mode */
      .vm-terms { border-top: 1px solid #eee; margin-top: 8px; padding-top: 8px; }
      .vm-terms-title { font-size: 11px; color: #999; margin-bottom: 6px; }
      .vm-term {
        display: inline-block;
        margin: 0 6px 6px 0;
        padding: 4px 8px;
        border: 1px solid #cfe3f7;
        border-radius: 6px;
        background: #f0f7ff;
        color: #4A90D9;
        font-size: 12px;
        cursor: pointer;
        font-family: inherit;
      }
      .vm-term:hover { background: #e0efff; }
      .vm-term-zh { color: #888; margin-left: 4px; }
    `;
  }

  // Dark overrides for the bubble (closed Shadow DOM → self-contained, no page leak)
  function darkBubbleStyles() {
    return `
      .vm-bubble { background: #24282e; color: #e4e6eb; box-shadow: 0 4px 20px rgba(0,0,0,0.5); }
      .vm-word-header, .vm-word { color: #f0f2f5; }
      .vm-translation { color: #e4e6eb; }
      .vm-phonetic, .vm-meaning, .vm-example-zh, .vm-loading-text, .vm-terms-title, .vm-term-zh { color: #9aa0a6; }
      .vm-example-en, .vm-sentence-en { color: #d4d7dc; }
      .vm-pos { background: #1e3a52; color: #7fb4e6; }
      .vm-examples, .vm-extra, .vm-terms { border-top-color: #3a3f47; }
      .vm-extra-row { color: #c8ccd2; }
      .vm-spinner { border-color: #3a3f47; border-top-color: #6aa9e0; }
      .vm-btn-close { background: #2c313a; color: #c8ccd2; }
      .vm-btn-close:hover { background: #333a44; }
      .vm-btn-speak { background: #24282e; color: #6aa9e0; border-color: #6aa9e0; }
      .vm-btn-speak:hover { background: #2c313a; }
      .vm-term { background: #1e3a52; color: #7fb4e6; border-color: #2c4a66; }
      .vm-term:hover { background: #24466a; }
    `;
  }

  // ============================================================
  // Saved-word highlighting on the page
  // ============================================================
  const HL_CLASS = 'vocabmaster-hl';
  const MAX_WORDS = 2000;   // cap regex size
  const MAX_HL = 600;       // cap highlights per page
  const MAX_EXAMINE = 15000; // cap text nodes scanned per pass (bounds regex cost)
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'CODE', 'PRE', 'KBD', 'A']);

  let hlRegex = null;
  let hlMap = null;         // lowercase word → translation
  let hlCount = 0;
  let hlObserver = null;
  let hlBusy = false;
  let hlScanQueue = new Set();
  let hlScanTimer = null;
  let hlInited = false;
  let hlGen = 0;            // invalidates in-flight init() runs across on/off toggles

  function escapeRegex(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  const idle = (fn) => (window.requestIdleCallback ? requestIdleCallback(fn, { timeout: 1500 }) : setTimeout(fn, 200));

  async function initHighlight() {
    if (hlInited) return;
    hlInited = true;
    const gen = ++hlGen;
    let resp;
    try {
      resp = await new Promise((resolve) => {
        if (!isExtensionValid()) return resolve(null);
        chrome.runtime.sendMessage({ type: 'GET_VOCAB_SET' }, resolve);
      });
    } catch { resp = null; }
    // superseded by a newer toggle, or torn down while the request was in flight
    if (gen !== hlGen || !hlInited) return;
    if (!resp || !resp.ok || !resp.words || resp.words.length === 0) {
      hlInited = false; // allow a later retry (network was down / library was empty)
      return;
    }

    hlMap = new Map();
    const words = [];
    for (const w of resp.words) {
      const key = w.word.toLowerCase();
      if (hlMap.has(key)) continue;
      hlMap.set(key, w.translation);
      words.push(w.word);
      if (words.length >= MAX_WORDS) break;
    }
    // longer words first so "take care of" wins over "care"
    words.sort((a, b) => b.length - a.length);
    try {
      hlRegex = new RegExp(`\\b(${words.map(escapeRegex).join('|')})\\b`, 'gi');
    } catch { hlInited = false; return; }

    startHighlightObserver();
    // defer the first full-document scan off the critical path
    idle(() => { if (gen === hlGen) scanAndHighlight(document.body); });
  }

  function teardownHighlight() {
    hlGen++; // invalidate any init() awaiting a response
    hlInited = false;
    hlObserver?.disconnect();
    hlObserver = null;
    clearTimeout(hlScanTimer);
    hlScanQueue.clear();
    hlRegex = null;
    hlMap = null;
    hlCount = 0;
    document.querySelectorAll(`.${HL_CLASS}`).forEach(unwrap);
  }

  function unwrap(span) {
    const parent = span.parentNode;
    if (!parent) return;
    parent.replaceChild(document.createTextNode(span.textContent), span);
    parent.normalize();
  }

  function isSkippable(el) {
    for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
      if (SKIP_TAGS.has(e.tagName)) return true;
      if (e.isContentEditable) return true;
      if (e.id === HOST_ID) return true;
      if (e.classList && e.classList.contains(HL_CLASS)) return true;
    }
    return false;
  }

  function scanAndHighlight(root) {
    if (!hlRegex || hlCount >= MAX_HL || !root || root.nodeType !== Node.ELEMENT_NODE) return;
    hlBusy = true;
    try {
      let examined = 0;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          // bound total work: stop examining nodes once the cap is hit
          if (++examined > MAX_EXAMINE) return NodeFilter.FILTER_REJECT;
          if (!node.nodeValue || node.nodeValue.length < 2) return NodeFilter.FILTER_REJECT;
          const p = node.parentElement;
          if (!p || isSkippable(p)) return NodeFilter.FILTER_REJECT;
          hlRegex.lastIndex = 0;
          return hlRegex.test(node.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        }
      });
      const targets = [];
      let n;
      while ((n = walker.nextNode())) {
        targets.push(n);
        if (targets.length >= 400) break;
      }
      targets.forEach(highlightTextNode);
    } finally {
      hlBusy = false;
    }
  }

  function highlightTextNode(node) {
    if (hlCount >= MAX_HL) return;
    const text = node.nodeValue;
    hlRegex.lastIndex = 0;
    let m, last = 0, frag = null;
    while ((m = hlRegex.exec(text)) !== null) {
      if (hlCount >= MAX_HL) break;
      if (!frag) frag = document.createDocumentFragment();
      if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      const span = document.createElement('span');
      span.className = HL_CLASS;
      span.textContent = m[0];
      const tr = hlMap.get(m[0].toLowerCase());
      if (tr) span.title = tr;
      span.dataset.vmWord = m[0];
      frag.appendChild(span);
      last = m.index + m[0].length;
      hlCount++;
      if (m.index === hlRegex.lastIndex) hlRegex.lastIndex++;
    }
    if (frag) {
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      node.parentNode?.replaceChild(frag, node);
    }
  }

  function startHighlightObserver() {
    hlObserver?.disconnect(); // never leave a previous observer running
    hlObserver = new MutationObserver((muts) => {
      if (hlBusy || hlCount >= MAX_HL) return;
      for (const mu of muts) {
        for (const node of mu.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE &&
              node.id !== HOST_ID &&
              !(node.classList && node.classList.contains(HL_CLASS))) {
            hlScanQueue.add(node);
          }
        }
      }
      if (hlScanQueue.size === 0) return;
      clearTimeout(hlScanTimer);
      hlScanTimer = setTimeout(flushHighlightQueue, 500);
    });
    hlObserver.observe(document.body, { childList: true, subtree: true });
  }

  function flushHighlightQueue() {
    const roots = [...hlScanQueue];
    hlScanQueue.clear();
    roots.forEach(r => { if (r.isConnected) scanAndHighlight(r); });
  }

  // Click a highlight → open the full translation bubble for that word
  document.addEventListener('click', (e) => {
    const hl = e.target.closest?.(`.${HL_CLASS}`);
    if (!hl) return;
    const rect = hl.getBoundingClientRect();
    const block = hl.closest('p, div, li, td, section, article') || hl.parentElement;
    const ctx = (block?.textContent || '').slice(0, 300);
    showBubble(hl.dataset.vmWord, ctx, rect);
  });
})();
