importScripts('../lib/storage.js', '../lib/gemini.js', '../lib/supabase.js');

// ============================================================
// Context Menu
// ============================================================
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'vocabmaster-add',
    title: '添加到 VocabMaster',
    contexts: ['selection']
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'vocabmaster-add') return;

  const word = info.selectionText?.trim();
  if (!word) return;

  const config = await getConfig();
  if (!isConfigured(config)) {
    chrome.tabs.sendMessage(tab.id, {
      type: 'SHOW_NOTIFICATION',
      message: '请先在 VocabMaster 设置中配置 API Key'
    });
    return;
  }

  try {
    let context = '';
    try {
      const [result] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          const sel = window.getSelection();
          if (sel.rangeCount > 0) {
            const node = sel.anchorNode?.parentElement;
            return node?.textContent?.substring(0, 300) || '';
          }
          return '';
        }
      });
      context = result?.result || '';
    } catch {
      // Can't get context from some pages
    }

    const data = await callGemini(word, context, config.geminiKey);
    data.context = context;
    await saveWordWithFallback(data, config);

    chrome.tabs.sendMessage(tab.id, {
      type: 'SHOW_NOTIFICATION',
      message: `已保存「${data.word}」— ${data.translation}`
    });
  } catch (e) {
    chrome.tabs.sendMessage(tab.id, {
      type: 'SHOW_NOTIFICATION',
      message: `添加失败：${e.message}`
    });
  }
});

// ============================================================
// Message Handler
// ============================================================
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message).then(sendResponse).catch(e => {
    sendResponse({ ok: false, error: e.message });
  });
  return true;
});

async function handleMessage(message) {
  const config = await getConfig();

  switch (message.type) {
    case 'TRANSLATE': {
      if (!config.geminiKey) {
        return { ok: false, error: '请先配置 Gemini API Key' };
      }
      const data = await callGemini(message.word, message.context || '', config.geminiKey);
      return { ok: true, data };
    }

    case 'SAVE_WORD': {
      if (!isConfigured(config)) {
        return { ok: false, error: '请先完成设置' };
      }
      return await saveWordWithFallback(message.wordData, config);
    }

    case 'GET_WORDS': {
      if (!config.supaUrl || !config.supaKey || !config.userName) {
        return { ok: false, error: '请先配置 Supabase 和用户名' };
      }
      const result = await supabaseGetWords(config, message.options || {});
      return { ok: true, data: result.data, total: result.total, rlsWarning: result.rlsWarning };
    }

    case 'UPDATE_MASTERY': {
      if (!config.supaUrl || !config.supaKey) {
        return { ok: false, error: '未配置 Supabase' };
      }
      await supabaseUpdateMastery(message.id, message.mastery, config);
      return { ok: true };
    }

    case 'DELETE_WORD': {
      if (!config.supaUrl || !config.supaKey) {
        return { ok: false, error: '未配置 Supabase' };
      }
      await supabaseDeleteWord(message.id, config);
      return { ok: true };
    }

    case 'TEST_CONNECTION': {
      let geminiOk = false;
      let supabaseOk = false;
      let geminiError = '';
      let supabaseError = '';

      if (config.geminiKey) {
        try {
          await callGemini('hello', '', config.geminiKey);
          geminiOk = true;
        } catch (e) { geminiError = e.message; }
      } else {
        geminiError = '未填写 API Key';
      }

      if (config.supaUrl && config.supaKey) {
        try {
          supabaseOk = await supabaseCheckConnection(config);
        } catch (e) { supabaseError = e.message; }
      } else {
        supabaseError = '未填写 URL 或 Key';
      }

      return { ok: true, gemini: geminiOk, supabase: supabaseOk, geminiError, supabaseError };
    }

    case 'IMPORT_WORDS': {
      if (!isConfigured(config)) {
        return { ok: false, error: '请先完成设置' };
      }
      const result = await supabaseBatchSave(message.words, config);
      return { ok: true, ...result };
    }

    default:
      return { ok: false, error: `未知消息类型: ${message.type}` };
  }
}

// ============================================================
// Offline Fallback
// ============================================================
async function saveWordWithFallback(wordData, config) {
  try {
    const data = await supabaseSaveWord(wordData, config);
    await flushPendingSync(config);
    return { ok: true, data };
  } catch {
    const { pendingSync = [] } = await chrome.storage.local.get('pendingSync');
    pendingSync.push({ ...wordData, _queuedAt: Date.now() });
    await chrome.storage.local.set({ pendingSync });
    return { ok: true, offline: true };
  }
}

async function flushPendingSync(config) {
  const { pendingSync = [] } = await chrome.storage.local.get('pendingSync');
  if (pendingSync.length === 0) return;

  const remaining = [];
  for (const item of pendingSync) {
    try {
      const { _queuedAt, ...wordData } = item;
      await supabaseSaveWord(wordData, config);
    } catch {
      remaining.push(item);
    }
  }
  await chrome.storage.local.set({ pendingSync: remaining });
}
