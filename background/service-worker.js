import { getConfig, isConfigured } from '../lib/storage.js';
import { callGemini, callGeminiGrammar, callGeminiJudge } from '../lib/gemini.js';
import {
  supabaseSaveWord, supabaseGetWords, supabaseUpdateWord,
  supabaseUpdateMastery, supabaseDeleteWord, supabaseBatchSave,
  supabaseDeleteAllWords, supabaseGetIncompleteWords, supabaseCheckConnection
} from '../lib/supabase.js';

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
      // Enrich words missing key data via Gemini, then batch save
      const words = message.words;
      const enriched = [];
      let enrichCount = 0;

      for (let i = 0; i < words.length; i++) {
        let w = words[i];
        const needsEnrich = !w.translation || !w.meaning_en || !w.examples;

        if (needsEnrich && config.geminiKey) {
          // Send progress to popup
          try {
            chrome.runtime.sendMessage({
              type: 'IMPORT_PROGRESS',
              current: i + 1,
              total: words.length,
              word: w.word,
              phase: 'translating'
            });
          } catch {}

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
              examples: data.examples || null,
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

      // Send saving phase progress
      try {
        chrome.runtime.sendMessage({
          type: 'IMPORT_PROGRESS',
          current: words.length,
          total: words.length,
          phase: 'saving'
        });
      } catch {}

      const result = await supabaseBatchSave(enriched, config);
      return { ok: true, ...result, enriched: enrichCount };
    }

    case 'CLEAR_LIBRARY': {
      if (!config.supaUrl || !config.supaKey || !config.userName) {
        return { ok: false, error: '请先完成设置' };
      }
      await supabaseDeleteAllWords(config);
      return { ok: true };
    }

    case 'ENRICH_WORDS': {
      if (!config.geminiKey) {
        return { ok: false, error: '请先配置 Gemini API Key' };
      }
      const incomplete = await supabaseGetIncompleteWords(config);
      if (incomplete.length === 0) {
        return { ok: true, enriched: 0, message: '所有单词数据已完整' };
      }

      let enriched = 0;
      for (let i = 0; i < incomplete.length; i++) {
        const word = incomplete[i];
        try {
          chrome.runtime.sendMessage({
            type: 'ENRICH_PROGRESS',
            current: i + 1,
            total: incomplete.length,
            word: word.word
          });
        } catch {}

        try {
          const data = await callGemini(word.word, word.context || '', config.geminiKey);
          await supabaseUpdateWord(word.id, {
            phonetic: word.phonetic || data.phonetic,
            pos: word.pos || data.pos,
            translation: word.translation || data.translation,
            meaning_en: word.meaning_en || data.meaning_en,
            freq_rank: word.freq_rank || data.freq_rank,
            examples: data.examples || word.examples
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
        if (config.supaUrl && config.supaKey && config.userName) {
          const wordsResp = await supabaseGetWords(config, { sort: 'created_at.desc' });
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
async function saveWordWithFallback(wordData, config) {
  try {
    const data = await supabaseSaveWord(wordData, config);
    await flushPendingSync(config);
    return { ok: true, data };
  } catch (e) {
    // Duplicate word error: return failure directly, don't queue offline
    if (e.message.includes('已在词库中')) {
      return { ok: false, error: e.message };
    }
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
