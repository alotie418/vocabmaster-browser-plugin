import { getConfig, isConfigured } from '../lib/storage.js';
import { callGemini, callGeminiSentence, callGeminiGrammar, callGeminiJudge } from '../lib/gemini.js';
import {
  dbSaveWord, dbGetWords, dbUpdateWord,
  dbUpdateMastery, dbDeleteWord, dbBatchSave,
  dbDeleteAllWords, dbGetIncompleteWords, dbCheckConnection,
  dbWordExists
} from '../lib/api.js';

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

// The target page may have no content script (chrome:// pages, PDFs,
// tabs opened before install) — swallow the rejection instead of leaking it
function notifyTab(tabId, message) {
  chrome.tabs.sendMessage(tabId, { type: 'SHOW_NOTIFICATION', message }).catch(() => {});
}

// Progress updates for popup; it may be closed, so ignore delivery failures
function broadcast(message) {
  chrome.runtime.sendMessage(message).catch(() => {});
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'vocabmaster-add') return;

  const word = info.selectionText?.trim();
  if (!word) return;

  const config = await getConfig();
  if (!isConfigured(config)) {
    notifyTab(tab.id, '请先在 VocabMaster 设置中配置 API Key');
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
    const result = await saveWordWithFallback(data, config);

    if (!result.ok) {
      notifyTab(tab.id, `添加失败：${result.error}`);
    } else if (result.offline) {
      notifyTab(tab.id, `已离线保存「${data.word}」，稍后自动同步`);
    } else {
      notifyTab(tab.id, `已保存「${data.word}」— ${data.translation}`);
    }
  } catch (e) {
    notifyTab(tab.id, `添加失败：${e.message}`);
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
      const context = message.context || '';
      // Same word in the same context → reuse cached result, saving Gemini quota
      const cacheKey = `v2\u0000${message.word.toLowerCase()}\u0000${context.slice(0, 120)}`;
      let data = await cacheGet(cacheKey);
      if (!data) {
        data = await callGemini(message.word, context, config.geminiKey);
        await cachePut(cacheKey, data);
      }

      // Tell the UI whether this word is already in the library
      let saved = false;
      if (config.apiUrl && config.apiToken && config.userName) {
        try { saved = await dbWordExists(data.word || message.word, config); } catch {}
      }
      return { ok: true, data, saved };
    }

    case 'TRANSLATE_SENTENCE': {
      if (!config.geminiKey) {
        return { ok: false, error: '请先配置 Gemini API Key' };
      }
      const data = await callGeminiSentence(message.sentence, config.geminiKey);
      return { ok: true, data };
    }

    case 'SAVE_WORD': {
      if (!isConfigured(config)) {
        return { ok: false, error: '请先完成设置' };
      }
      return await saveWordWithFallback(message.wordData, config);
    }

    case 'GET_WORDS': {
      if (!config.apiUrl || !config.apiToken || !config.userName) {
        return { ok: false, error: '请先配置 Worker API 和用户名' };
      }
      const result = await dbGetWords(config, message.options || {});
      return { ok: true, data: result.data, total: result.total };
    }

    case 'UPDATE_MASTERY': {
      if (!config.apiUrl || !config.apiToken) {
        return { ok: false, error: '未配置 Worker API' };
      }
      await dbUpdateMastery(message.id, message.mastery, config);
      return { ok: true };
    }

    case 'UPDATE_REVIEW': {
      // message.fields = SRS state computed client-side by lib/srs.js
      if (!config.apiUrl || !config.apiToken) {
        return { ok: false, error: '未配置 Worker API' };
      }
      await dbUpdateWord(message.id, message.fields, config);
      return { ok: true };
    }

    case 'DELETE_WORD': {
      if (!config.apiUrl || !config.apiToken) {
        return { ok: false, error: '未配置 Worker API' };
      }
      await dbDeleteWord(message.id, config);
      return { ok: true };
    }

    case 'TEST_CONNECTION': {
      let geminiOk = false;
      let dbOk = false;
      let geminiError = '';
      let dbError = '';

      if (config.geminiKey) {
        try {
          await callGemini('hello', '', config.geminiKey);
          geminiOk = true;
        } catch (e) { geminiError = e.message; }
      } else {
        geminiError = '未填写 API Key';
      }

      if (config.apiUrl && config.apiToken) {
        try {
          dbOk = await dbCheckConnection(config);
        } catch (e) { dbError = e.message; }
      } else {
        dbError = '未填写 API 地址或 Token';
      }

      return { ok: true, gemini: geminiOk, db: dbOk, geminiError, dbError };
    }

    case 'IMPORT_WORDS': {
      if (!isConfigured(config)) {
        return { ok: false, error: '请先完成设置' };
      }
      // Enrich words missing key data via Gemini, then batch save
      const words = message.words;
      const enriched = [];
      let enrichCount = 0;

      for (let i = 0; i < words.length; i++) {
        let w = words[i];
        const needsEnrich = !w.translation || !w.meaning_en || !w.examples;

        if (needsEnrich && config.geminiKey) {
          broadcast({
            type: 'IMPORT_PROGRESS',
            current: i + 1,
            total: words.length,
            word: w.word,
            phase: 'translating'
          });

          try {
            const data = await callGemini(w.word, '', config.geminiKey);
            // Merge: keep existing CSV data, fill in missing fields from Gemini
            w = {
              word: w.word,
              phonetic: w.phonetic || data.phonetic,
              pos: w.pos || data.pos,
              translation: w.translation || data.translation,
              meaning_en: w.meaning_en || data.meaning_en,
              freq_rank: w.freq_rank || data.freq_rank,
              examples: w.examples || data.examples || null,
              context: w.context || null,
              synonyms: data.synonyms || null,
              root: data.root || null,
              mnemonic: data.mnemonic || null,
              mastery: w.mastery || 0
            };
            enrichCount++;
          } catch (e) {
            // Gemini failed for this word, save what we have
          }

          // Rate limit: wait 4s between Gemini calls
          if (i < words.length - 1 && needsEnrich) {
            await new Promise(r => setTimeout(r, 4000));
          }
        }

        enriched.push(w);
      }

      broadcast({
        type: 'IMPORT_PROGRESS',
        current: words.length,
        total: words.length,
        phase: 'saving'
      });

      const result = await dbBatchSave(enriched, config);
      return { ok: true, ...result, enriched: enrichCount };
    }

    case 'CLEAR_LIBRARY': {
      if (!config.apiUrl || !config.apiToken || !config.userName) {
        return { ok: false, error: '请先完成设置' };
      }
      await dbDeleteAllWords(config);
      return { ok: true };
    }

    case 'ENRICH_WORDS': {
      if (!config.geminiKey) {
        return { ok: false, error: '请先配置 Gemini API Key' };
      }
      const incomplete = await dbGetIncompleteWords(config);
      if (incomplete.length === 0) {
        return { ok: true, enriched: 0, message: '所有单词数据已完整' };
      }

      let enriched = 0;
      for (let i = 0; i < incomplete.length; i++) {
        const word = incomplete[i];
        broadcast({
          type: 'ENRICH_PROGRESS',
          current: i + 1,
          total: incomplete.length,
          word: word.word
        });

        try {
          const data = await callGemini(word.word, word.context || '', config.geminiKey);
          await dbUpdateWord(word.id, {
            phonetic: word.phonetic || data.phonetic,
            pos: word.pos || data.pos,
            translation: word.translation || data.translation,
            meaning_en: word.meaning_en || data.meaning_en,
            freq_rank: word.freq_rank || data.freq_rank,
            examples: data.examples || word.examples,
            // backfill enrichment (packed into notes by the Worker)
            synonyms: data.synonyms || null,
            root: data.root || null,
            mnemonic: data.mnemonic || null
          }, config);
          enriched++;
        } catch {}

        if (i < incomplete.length - 1) {
          await new Promise(r => setTimeout(r, 4000));
        }
      }

      return { ok: true, enriched, total: incomplete.length };
    }

    case 'GENERATE_GRAMMAR': {
      if (!config.geminiKey) {
        return { ok: false, error: '请先配置 Gemini API Key' };
      }
      let wordList = [];
      try {
        if (config.apiUrl && config.apiToken && config.userName) {
          const wordsResp = await dbGetWords(config, { sort: 'created_at.desc' });
          wordList = wordsResp.data.map(w => w.word);
        }
      } catch {}
      // Shuffle and pick 8 words
      const shuffled = wordList.sort(() => Math.random() - 0.5);
      const sample = shuffled.slice(0, Math.min(8, shuffled.length));
      const exercises = await callGeminiGrammar(sample, message.exerciseType || 'mixed', config.geminiKey);
      return { ok: true, data: exercises };
    }

    case 'TTS': {
      const audioBase64 = await googleTTS(message.word);
      return { ok: true, audio: audioBase64 };
    }

    case 'JUDGE_SENTENCE': {
      if (!config.geminiKey) {
        return { ok: false, error: '请先配置 Gemini API Key' };
      }
      const result = await callGeminiJudge(message.sentence, message.requirement, config.geminiKey);
      return { ok: true, data: result };
    }

    default:
      return { ok: false, error: `未知消息类型: ${message.type}` };
  }
}

// ============================================================
// Offline Fallback
// ============================================================
// fetch rejects with TypeError when the request never reached the server
// (offline, DNS failure). Safari reports "Load failed".
function isNetworkError(e) {
  return e instanceof TypeError || /Failed to fetch|NetworkError|Load failed/i.test(e.message || '');
}

async function saveWordWithFallback(wordData, config) {
  try {
    const data = await dbSaveWord(wordData, config);
    await flushPendingSync(config);
    return { ok: true, data };
  } catch (e) {
    // Only queue when the request never reached the server (offline).
    // Persistent API errors (duplicate, RLS, bad key) must surface to the user,
    // otherwise words silently pile up in a queue that can never flush.
    if (isNetworkError(e)) {
      const { pendingSync = [] } = await chrome.storage.local.get('pendingSync');
      pendingSync.push({ ...wordData, _queuedAt: Date.now() });
      await chrome.storage.local.set({ pendingSync });
      return { ok: true, offline: true };
    }
    return { ok: false, error: e.message };
  }
}

// flush only runs after a successful save, so the network is up; give up on an
// item that still keeps failing (e.g. bad data → persistent 500) instead of
// retrying it forever and silently on every future save
const MAX_SYNC_ATTEMPTS = 5;

async function flushPendingSync(config) {
  const { pendingSync = [] } = await chrome.storage.local.get('pendingSync');
  if (pendingSync.length === 0) return;

  const remaining = [];
  for (const item of pendingSync) {
    try {
      const { _queuedAt, _attempts, ...wordData } = item;
      await dbSaveWord(wordData, config);
    } catch (e) {
      // A word saved elsewhere in the meantime is done — drop it
      if (e.code === 'DUPLICATE') continue;
      const attempts = (item._attempts || 0) + 1;
      if (attempts < MAX_SYNC_ATTEMPTS) {
        remaining.push({ ...item, _attempts: attempts });
      } else {
        console.warn(`VocabMaster: 放弃同步「${item.word}」，已重试 ${attempts} 次仍失败`, e.message);
      }
    }
  }
  await chrome.storage.local.set({ pendingSync: remaining });
}

// ============================================================
// Translation Cache (chrome.storage.local, LRU by insertion time)
// ============================================================
const CACHE_MAX = 200;

async function cacheGet(key) {
  const { translationCache = {} } = await chrome.storage.local.get('translationCache');
  return translationCache[key]?.data || null;
}

async function cachePut(key, data) {
  const { translationCache = {} } = await chrome.storage.local.get('translationCache');
  translationCache[key] = { data, at: Date.now() };
  const keys = Object.keys(translationCache);
  if (keys.length > CACHE_MAX) {
    keys.sort((a, b) => translationCache[a].at - translationCache[b].at);
    keys.slice(0, keys.length - CACHE_MAX).forEach(k => delete translationCache[k]);
  }
  await chrome.storage.local.set({ translationCache });
}

// ============================================================
// Google Translate TTS
// ============================================================
async function googleTTS(text) {
  const url = `https://translate.google.com/translate_tts?ie=UTF-8&tl=en-US&client=tw-ob&q=${encodeURIComponent(text)}`;
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`TTS request failed: ${resp.status}`);
  const buf = await resp.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}
