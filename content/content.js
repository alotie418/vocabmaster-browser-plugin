// VocabMaster Content Script
// Injected into every page for text selection translation

(function () {
  const HOST_ID = 'vocabmaster-host';
  let currentHost = null;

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
  document.addEventListener('mouseup', (e) => {
    // Ignore clicks inside our own bubble
    if (currentHost && currentHost.contains(e.target)) return;

    // Small delay to let selection finalize
    setTimeout(() => {
      const selection = window.getSelection();
      const text = selection?.toString().trim();

      if (!text || text.length > 80) return;
      // Must look like English text (allow apostrophes, hyphens, spaces for phrases)
      if (!/^[a-zA-Z][\w\s'-]{0,78}$/.test(text)) return;

      const range = selection.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      const context = extractContext(selection);

      showBubble(text, context, rect);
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
  function showBubble(word, context, selectionRect) {
    removeBubble();

    currentHost = document.createElement('div');
    currentHost.id = HOST_ID;
    currentHost.style.cssText = 'position:absolute;z-index:2147483647;';
    document.body.appendChild(currentHost);

    const shadow = currentHost.attachShadow({ mode: 'closed' });

    // Inject styles
    const style = document.createElement('style');
    style.textContent = getBubbleStyles();
    shadow.appendChild(style);

    // Create bubble
    const bubble = document.createElement('div');
    bubble.className = 'vm-bubble';
    bubble.innerHTML = `
      <div class="vm-loading">
        <div class="vm-word-header">${escapeHtml(word)}</div>
        <div class="vm-spinner"></div>
        <div class="vm-loading-text">正在翻译...</div>
      </div>
    `;
    shadow.appendChild(bubble);

    // Position bubble
    positionBubble(currentHost, selectionRect);

    // Request translation
    sendMessage({ type: 'TRANSLATE', word, context }, (response) => {
      if (chrome.runtime.lastError || !response) {
        bubble.innerHTML = `
          <div class="vm-error">
            <div class="vm-word-header">${escapeHtml(word)}</div>
            <div>翻译失败，请检查设置</div>
            <button class="vm-btn vm-btn-close">关闭</button>
          </div>
        `;
        bubble.querySelector('.vm-btn-close').addEventListener('click', removeBubble);
        return;
      }

      if (!response.ok) {
        bubble.innerHTML = `
          <div class="vm-error">
            <div class="vm-word-header">${escapeHtml(word)}</div>
            <div>${escapeHtml(response.error)}</div>
            <button class="vm-btn vm-btn-close">关闭</button>
          </div>
        `;
        bubble.querySelector('.vm-btn-close').addEventListener('click', removeBubble);
        return;
      }

      const data = response.data;
      data.context = context;
      renderBubbleResult(bubble, data);
    });
  }

  function renderBubbleResult(bubble, data) {
    const freqClass = data.freq_rank <= 3 ? 'freq-common' : data.freq_rank <= 6 ? 'freq-medium' : 'freq-rare';

    let examplesHtml = '';
    if (data.examples && data.examples.length > 0) {
      examplesHtml = '<div class="vm-examples">' +
        data.examples.map(ex => `
          <div class="vm-example">
            <div class="vm-example-en">${escapeHtml(ex.en)}</div>
            <div class="vm-example-zh">${escapeHtml(ex.zh)}</div>
          </div>
        `).join('') +
        '</div>';
    }

    bubble.innerHTML = `
      <div class="vm-result">
        <div class="vm-header">
          <span class="vm-word">${escapeHtml(data.word)}</span>
          <span class="vm-phonetic">${escapeHtml(data.phonetic || '')}</span>
        </div>
        <div class="vm-tags">
          <span class="vm-pos">${escapeHtml(data.pos || '')}</span>
          <span class="vm-freq ${freqClass}">词频 ${data.freq_rank || '?'}</span>
        </div>
        <div class="vm-translation">${escapeHtml(data.translation)}</div>
        <div class="vm-meaning">${escapeHtml(data.meaning_en || '')}</div>
        ${examplesHtml}
        <div class="vm-actions">
          <button class="vm-btn vm-btn-save">保存</button>
          <button class="vm-btn vm-btn-speak">发音</button>
          <button class="vm-btn vm-btn-close">关闭</button>
        </div>
      </div>
    `;

    // Event handlers
    bubble.querySelector('.vm-btn-speak').addEventListener('click', () => {
      speak(data.word);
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
    const BUBBLE_MAX_HEIGHT = 400;

    let top = rect.bottom + MARGIN + window.scrollY;
    let left = rect.left + window.scrollX;

    // Flip above if below viewport
    if (rect.bottom + MARGIN + BUBBLE_MAX_HEIGHT > window.innerHeight) {
      top = rect.top - BUBBLE_MAX_HEIGHT - MARGIN + window.scrollY;
      if (top < window.scrollY) top = rect.bottom + MARGIN + window.scrollY;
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
  function showNotification(message) {
    removeBubble();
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
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  function getBubbleStyles() {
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

      /* Examples */
      .vm-examples { border-top: 1px solid #eee; padding-top: 8px; margin-top: 4px; }
      .vm-example { margin-bottom: 6px; }
      .vm-example-en { color: #333; font-size: 13px; }
      .vm-example-zh { color: #888; font-size: 12px; margin-top: 1px; }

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
    `;
  }
})();
