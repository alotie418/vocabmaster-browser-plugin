import { getConfig, isConfigured, hasAIConfig } from '../lib/storage.js';
import { STOPWORDS } from '../lib/stopwords.js';
import {
  callGemini, callGeminiSentence, callGeminiGrammar, callGeminiJudge,
  callArticleVocab, callArticleTranslation, callArticleGrammar,
  callGrammarPointExercises, callGrammarLesson,
  aiDelayMs
} from '../lib/gemini.js';
import {
  dbSaveWord, dbGetWords, dbUpdateWord,
  dbUpdateMastery, dbDeleteWord, dbBatchSave, dbBulkWords,
  dbDeleteAllWords, dbGetIncompleteWords, dbCheckConnection,
  dbWordExists,
  dbSaveGrammarPoints, dbGetGrammarPoints, dbUpdateGrammarPoint, dbDeleteGrammarPoint,
  dbSaveSentences, dbGetSentenceSkills, dbUpdateSentenceSkill, dbDeleteSentence
} from '../lib/api.js';
import { capExercisePool, freshCount } from '../lib/grammar-pool.js';

// ============================================================
// Context Menu + lifecycle
// ============================================================
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'vocabmaster-add',
    title: '添加到 VocabMaster',
    contexts: ['selection']
  });
  // optional chaining: older Safari builds ship without the alarms API
  chrome.alarms?.create('dueRefresh', { periodInMinutes: 60 });
  updateBadge();
});

chrome.runtime.onStartup?.addListener(() => updateBadge());
chrome.alarms?.onAlarm.addListener((a) => {
  if (a.name === 'dueRefresh') { updateBadge(); maybeReviewReminder(); }
  if (a.name === 'enrichTick') processEnrichBatch();
  if (a.name === 'grammarGenTick') processGrammarGenBatch();
});

// Clicking the reminder notification opens the full-page practice view
chrome.notifications?.onClicked.addListener((id) => {
  if (id === 'vm-review-reminder') {
    chrome.tabs.create({ url: chrome.runtime.getURL('practice.html') });
    chrome.notifications.clear(id);
  }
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

    const data = await callGemini(word, context, config);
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
      if (!hasAIConfig(config)) {
        return { ok: false, error: '请先配置 AI 模型' };
      }
      const context = message.context || '';
      // Same word in the same context and model → reuse cached result, saving quota.
      // The model is part of the key so switching providers never serves stale output.
      const modelTag = (config.aiModel || '').trim() || 'gemini-2.5-flash';
      const cacheKey = `v3\u0000${modelTag}\u0000${message.word.toLowerCase()}\u0000${context.slice(0, 120)}`;
      let data = await cacheGet(cacheKey);
      if (!data) {
        data = await callGemini(message.word, context, config);
        await cachePut(cacheKey, data);
      }

      // Tell the UI whether this word is already in the library
      let saved = false;
      if (config.apiUrl && config.apiToken && config.userName) {
        try { saved = await dbWordExists(data.word || message.word, config); } catch {}
      }
      recordTranslateHistory(data); // keep a "recently looked up" list
      return { ok: true, data, saved };
    }

    case 'TRANSLATE_SENTENCE': {
      if (!hasAIConfig(config)) {
        return { ok: false, error: '请先配置 AI 模型' };
      }
      const data = await callGeminiSentence(message.sentence, config);
      return { ok: true, data };
    }

    case 'SAVE_WORD': {
      if (!isConfigured(config)) {
        return { ok: false, error: '请先完成设置' };
      }
      const result = await saveWordWithFallback(message.wordData, config);
      updateBadge(); // a new word is due immediately
      return result;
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
      // isNew: the card had never been reviewed before this grade (counts
      // against the daily new-word quota). correct: drives the retention metric.
      await recordReview('vocab', !!message.isNew, message.correct !== false);
      updateBadge();
      return { ok: true };
    }

    case 'UPDATE_GRAMMAR_REVIEW': {
      // Grammar review write-back: fields = SM-2 output from lib/srs.js plus
      // the mutated exercises array (one PATCH covers schedule + 错题 bookkeeping).
      // Counts toward 打卡 (dailyStats) but never reviewHistory (vocab-only).
      if (!config.apiUrl || !config.apiToken) {
        return { ok: false, error: '未配置 Worker API' };
      }
      await dbUpdateGrammarPoint(message.id, message.fields, config);
      await recordReview('grammar', false, message.correct !== false);
      // reviews consume the pool — top it back up in the background
      if (freshCount(message.fields?.exercises) < 2) startGrammarGen();
      updateBadge();
      return { ok: true };
    }

    case 'SAVE_SENTENCES': {
      if (!config.apiUrl || !config.apiToken || !config.userName) {
        return { ok: false, error: '请先配置 Worker API 和用户名' };
      }
      const result = await dbSaveSentences(message.sentences || [], config);
      updateBadge();
      return { ok: true, ...result };
    }

    case 'GET_SENTENCE_SKILLS': {
      if (!config.apiUrl || !config.apiToken || !config.userName) {
        return { ok: false, error: '请先配置 Worker API 和用户名' };
      }
      const result = await dbGetSentenceSkills(config, message.options || {});
      return { ok: true, data: result.data, total: result.total };
    }

    case 'UPDATE_SENTENCE_REVIEW': {
      if (!config.apiUrl || !config.apiToken) {
        return { ok: false, error: '未配置 Worker API' };
      }
      if (!['reconstruct', 'dictation'].includes(message.skill)) {
        return { ok: false, error: '未知的句子练习类型' };
      }
      await dbUpdateSentenceSkill(message.id, message.skill, message.fields || {}, config);
      await recordReview('sentence', false, message.correct !== false);
      updateBadge();
      return { ok: true };
    }

    case 'UPDATE_SENTENCE_SKILL': {
      // Non-review patch used to latch an independently passed delayed check
      // without advancing the skill's long-term interval or daily counters.
      if (!config.apiUrl || !config.apiToken) {
        return { ok: false, error: '未配置 Worker API' };
      }
      if (!['reconstruct', 'dictation'].includes(message.skill)) {
        return { ok: false, error: '未知的句子练习类型' };
      }
      const fields = {};
      for (const key of ['produced', 'mastery']) {
        if (key in (message.fields || {})) fields[key] = message.fields[key];
      }
      if (Object.keys(fields).length) {
        await dbUpdateSentenceSkill(message.id, message.skill, fields, config);
      }
      return { ok: true };
    }

    case 'DELETE_SENTENCE': {
      if (!config.apiUrl || !config.apiToken) {
        return { ok: false, error: '未配置 Worker API' };
      }
      await dbDeleteSentence(message.id, config);
      updateBadge();
      return { ok: true };
    }

    case 'UPDATE_WORD': {
      // User edit of word fields. Not a review — must NOT touch dailyStats/badge.
      // Whitelist to editable fields so an edit can never rewrite SRS scheduling.
      if (!config.apiUrl || !config.apiToken) {
        return { ok: false, error: '未配置 Worker API' };
      }
      const ALLOWED = ['translation', 'meaning_en', 'pos', 'note', 'examples', 'tags'];
      const fields = {};
      for (const k of ALLOWED) if (k in (message.fields || {})) fields[k] = message.fields[k];
      if (Object.keys(fields).length === 0) return { ok: true };
      await dbUpdateWord(message.id, fields, config);
      return { ok: true };
    }

    case 'GET_DAILY_STATS': {
      const { dailyStats = {} } = await chrome.storage.local.get('dailyStats');
      const today = localDate();
      const todayCount = dailyStats.day === today ? (dailyStats.count || 0) : 0;
      const todayNew = dailyStats.day === today ? (dailyStats.newCount || 0) : 0;
      const todayGrammar = dailyStats.day === today ? (dailyStats.grammarCount || 0) : 0;
      const todaySentence = dailyStats.day === today ? (dailyStats.sentenceCount || 0) : 0;
      let streak = dailyStats.streak || 0;
      // streak is broken if the last active day was neither today nor yesterday
      if (dailyStats.day && dailyStats.day !== today && dailyStats.day !== yesterday(today)) streak = 0;
      return { ok: true, todayCount, todayNew, todayGrammar, todaySentence, streak };
    }

    case 'GET_DUE_COUNTS': {
      // Today's workload split: due reviews + remaining new-word quota
      if (!config.apiUrl || !config.apiToken || !config.userName) {
        return { ok: false, error: '未配置' };
      }
      const counts = await getDueCounts(config);
      return { ok: true, ...counts };
    }

    case 'GET_REVIEW_HISTORY': {
      const { reviewHistory = {} } = await chrome.storage.local.get('reviewHistory');
      return { ok: true, history: reviewHistory };
    }

    case 'GET_TRANSLATE_HISTORY': {
      const { translateHistory = [] } = await chrome.storage.local.get('translateHistory');
      return { ok: true, history: translateHistory };
    }

    case 'CLEAR_TRANSLATE_HISTORY': {
      await chrome.storage.local.remove('translateHistory');
      return { ok: true };
    }

    case 'GET_VOCAB_SET': {
      // Light word list for on-page highlighting: not-yet-mastered words only
      if (!config.apiUrl || !config.apiToken || !config.userName) {
        return { ok: false, error: '未配置' };
      }
      const { data } = await dbGetWords(config, { limit: 5000 });
      // Skip function words (the/a/of/…) and anything shorter than 3 letters —
      // after a basic-vocabulary import they would flood every page with highlights.
      const words = data
        .filter(w => (w.mastery || 0) < 2 && w.word
          && w.word.length >= 3 && !STOPWORDS.has(w.word.toLowerCase()))
        .map(w => ({ word: w.word, translation: w.translation || '' }));
      return { ok: true, words };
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

      if (hasAIConfig(config)) {
        try {
          await callGemini('hello', '', config);
          geminiOk = true;
        } catch (e) { geminiError = e.message; }
      } else {
        geminiError = '未配置 AI 模型';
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

        // skipEnrich: caller saves fast and lets the background enrich queue backfill
        if (needsEnrich && hasAIConfig(config) && !message.skipEnrich) {
          broadcast({
            type: 'IMPORT_PROGRESS',
            current: i + 1,
            total: words.length,
            word: w.word,
            phase: 'translating'
          });

          try {
            const data = await callGemini(w.word, '', config);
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
              tags: w.tags || null,
              synonyms: data.synonyms || null,
              root: data.root || null,
              mnemonic: data.mnemonic || null,
              mastery: w.mastery || 0
            };
            enrichCount++;
          } catch (e) {
            // Gemini failed for this word, save what we have
          }

          // Rate limit between AI calls (provider-dependent)
          if (i < words.length - 1 && needsEnrich) {
            await new Promise(r => setTimeout(r, aiDelayMs(config)));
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
      updateBadge();
      return { ok: true };
    }

    case 'ENRICH_WORDS': {
      // Kick off the alarm-driven enrich queue (survives service-worker restarts;
      // each tick re-derives the remaining incomplete words from the API).
      if (!hasAIConfig(config)) {
        return { ok: false, error: '请先配置 AI 模型' };
      }
      const incomplete = await dbGetIncompleteWords(config);
      if (incomplete.length === 0) {
        return { ok: true, queued: 0, message: '所有单词数据已完整' };
      }
      await chrome.storage.local.set({
        enrichState: { total: incomplete.length, done: 0, failed: {} }
      });
      chrome.alarms?.create('enrichTick', { periodInMinutes: 1 });
      processEnrichBatch();
      return { ok: true, queued: incomplete.length };
    }

    case 'ENRICH_STOP': {
      chrome.alarms?.clear('enrichTick');
      await chrome.storage.local.remove('enrichState');
      return { ok: true };
    }

    case 'ENRICH_STATUS': {
      const { enrichState } = await chrome.storage.local.get('enrichState');
      // when idle, also report how many words still miss data (drives the enrich bar)
      let incomplete = null;
      if (!enrichState && config.apiUrl && config.apiToken && config.userName) {
        try { incomplete = (await dbGetIncompleteWords(config)).length; } catch {}
      }
      return { ok: true, running: !!enrichState, state: enrichState || null, incomplete };
    }

    case 'ENRICH_ONE': {
      // Re-generate one word's AI data. reform:true = overwrite the memory aids
      // (mnemonic/examples/synonyms/root) for a stubborn word — the meaning is
      // fine, the way it was framed just didn't stick.
      if (!hasAIConfig(config)) {
        return { ok: false, error: '请先配置 AI 模型' };
      }
      const w = message.word || {};
      if (!w.id || !w.word) return { ok: false, error: '缺少单词数据' };
      const fields = await enrichOneWord(w, config, !!message.reform);
      return { ok: true, data: fields };
    }

    case 'BULK_WORDS': {
      // Batch manage: delete / tag / untag / reset progress
      if (!config.apiUrl || !config.apiToken || !config.userName) {
        return { ok: false, error: '请先完成设置' };
      }
      const { changed } = await dbBulkWords(message.ids, message.action, message.tag, config);
      updateBadge(); // delete/reset change the due workload
      return { ok: true, changed };
    }

    case 'ANALYZE_ARTICLE': {
      // 精读 tab: read the passage directly, pull out words AND phrases worth learning
      if (!hasAIConfig(config)) {
        return { ok: false, error: '请先配置 AI 模型' };
      }
      const chunks = splitPassage(message.passage || '', 250, 8); // ≤250 words/chunk, ≤8 chunks
      const picked = [];
      const seen = new Set();
      for (let i = 0; i < chunks.length; i++) {
        if (i > 0) await new Promise(r => setTimeout(r, aiDelayMs(config))); // provider rate limit
        broadcast({ type: 'ANALYZE_PROGRESS', current: i + 1, total: chunks.length });
        try {
          const items = await callArticleVocab(chunks[i], config);
          for (const it of items) {
            const key = (it.term || '').toLowerCase().trim();
            if (key && !seen.has(key)) { seen.add(key); picked.push(it); }
          }
        } catch {
          // one failed chunk shouldn't kill the whole analysis
        }
      }
      return { ok: true, data: picked };
    }

    case 'TRANSLATE_ARTICLE': {
      // 精读 tab: sentence-by-sentence translation
      if (!hasAIConfig(config)) {
        return { ok: false, error: '请先配置 AI 模型' };
      }
      const chunks = splitPassage(message.passage || '', 250, 8);
      const sentences = [];
      for (let i = 0; i < chunks.length; i++) {
        if (i > 0) await new Promise(r => setTimeout(r, aiDelayMs(config)));
        try {
          const rows = await callArticleTranslation(chunks[i], config);
          for (const r of rows) if (r && r.en) sentences.push(r);
        } catch {}
      }
      return { ok: true, data: sentences };
    }

    case 'ANALYZE_ARTICLE_GRAMMAR': {
      // 精读 tab: key grammar points used across the passage. Chunk long
      // articles so the back half isn't ignored; dedupe points by name.
      if (!hasAIConfig(config)) {
        return { ok: false, error: '请先配置 AI 模型' };
      }
      const chunks = splitPassage(message.passage || '', 400, 3); // ≤3 passes
      const points = [];
      const seen = new Set();
      for (let i = 0; i < chunks.length; i++) {
        if (i > 0) await new Promise(r => setTimeout(r, aiDelayMs(config)));
        try {
          const ps = await callArticleGrammar(chunks[i], config);
          for (const p of ps) {
            const key = (p.point || '').trim();
            if (key && !seen.has(key)) { seen.add(key); points.push(p); }
          }
        } catch {
          // a failed chunk shouldn't drop the points already found
        }
      }
      return { ok: true, data: points.slice(0, 5) }; // keep it digestible
    }

    case 'GENERATE_GRAMMAR': {
      if (!hasAIConfig(config)) {
        return { ok: false, error: '请先配置 AI 模型' };
      }
      // Prefer an explicit word list (article study); else sample the library
      let sample = Array.isArray(message.words) ? message.words.filter(Boolean) : [];
      if (sample.length === 0) {
        let wordList = [];
        try {
          if (config.apiUrl && config.apiToken && config.userName) {
            const wordsResp = await dbGetWords(config, { sort: 'created_at.desc' });
            wordList = wordsResp.data.map(w => w.word);
          }
        } catch {}
        const shuffled = wordList.sort(() => Math.random() - 0.5);
        sample = shuffled.slice(0, Math.min(8, shuffled.length));
      } else {
        sample = sample.slice(0, 8);
      }
      const exercises = await callGeminiGrammar(sample, message.exerciseType || 'mixed', config);
      return { ok: true, data: exercises };
    }

    case 'SAVE_GRAMMAR_POINTS': {
      // Batch-save grammar points (from 阅读 close-reading / 语法 practice).
      // Duplicates are skipped server-side; the response carries the affected
      // rows (saved AND deduped) so callers immediately hold their ids.
      if (!config.apiUrl || !config.apiToken || !config.userName) {
        return { ok: false, error: '请先配置 Worker API 和用户名' };
      }
      const points = (message.points || []).filter(p => p && p.point);
      if (points.length === 0) return { ok: false, error: '没有可入库的语法点' };
      const result = await dbSaveGrammarPoints(points, config);
      if (result.saved > 0) startGrammarGen(); // backfill exercises for the new points
      updateBadge(); // a new point is due immediately (counted from PR2 on)
      return { ok: true, ...result };
    }

    case 'GET_GRAMMAR_POINTS': {
      if (!config.apiUrl || !config.apiToken || !config.userName) {
        return { ok: false, error: '请先配置 Worker API 和用户名' };
      }
      const result = await dbGetGrammarPoints(config, message.options || {});
      return { ok: true, data: result.data, total: result.total };
    }

    case 'UPDATE_GRAMMAR_POINT': {
      // Non-review edit (recording a missed exercise, clearing 错题 flags).
      // Whitelisted so it can never rewrite SRS scheduling, and it must NOT
      // touch dailyStats/badge — mirrors UPDATE_WORD.
      if (!config.apiUrl || !config.apiToken) {
        return { ok: false, error: '未配置 Worker API' };
      }
      // produced/mastery are allowed so the 造句挑战 can latch production
      // (unlocking 已掌握) WITHOUT rescheduling or counting a review — no SRS
      // scheduling columns (due_date/interval/ease/reps) are exposed here.
      const ALLOWED = ['explanation', 'examples', 'exercises', 'topic', 'produced', 'mastery'];
      const fields = {};
      for (const k of ALLOWED) if (k in (message.fields || {})) fields[k] = message.fields[k];
      if (Object.keys(fields).length === 0) return { ok: true };
      await dbUpdateGrammarPoint(message.id, fields, config);
      return { ok: true };
    }

    case 'DELETE_GRAMMAR_POINT': {
      if (!config.apiUrl || !config.apiToken) {
        return { ok: false, error: '未配置 Worker API' };
      }
      await dbDeleteGrammarPoint(message.id, config);
      updateBadge();
      return { ok: true };
    }

    case 'GENERATE_GRAMMAR_LESSON': {
      // Full lesson for a syllabus point (专题地图「学习」) — the client
      // previews it, then saves via SAVE_GRAMMAR_POINTS.
      if (!hasAIConfig(config)) {
        return { ok: false, error: '请先配置 AI 模型' };
      }
      if (!message.point) return { ok: false, error: '缺少语法点名称' };
      const lesson = await callGrammarLesson(message.point, message.topic, config);
      if (!lesson || !lesson.point) return { ok: false, error: '生成失败，请重试' };
      return { ok: true, data: lesson };
    }

    case 'GENERATE_GRAMMAR_FOR_POINT': {
      // On-demand exercises for one point (review-time fallback / 补题).
      // Takes the full point object so no extra GET is needed first.
      if (!hasAIConfig(config)) {
        return { ok: false, error: '请先配置 AI 模型' };
      }
      const point = message.point || {};
      if (!point.point) return { ok: false, error: '缺少语法点' };
      const fresh = await callGrammarPointExercises(point, config);
      const merged = capExercisePool(point.exercises, fresh);
      if (point.id && config.apiUrl && config.apiToken) {
        try { await dbUpdateGrammarPoint(point.id, { exercises: merged }, config); } catch {}
      }
      return { ok: true, data: merged };
    }

    case 'TTS': {
      // Youdao (real human recordings) → Google Translate TTS → (page-side
      // speechSynthesis if both fail). ok:false lets speak() fall back locally.
      const result = await fetchTTS(message.word);
      if (!result) return { ok: false, error: 'TTS 不可用' };
      return { ok: true, audio: result.audio, source: result.source };
    }

    case 'JUDGE_SENTENCE': {
      if (!hasAIConfig(config)) {
        return { ok: false, error: '请先配置 AI 模型' };
      }
      const result = await callGeminiJudge(message.sentence, message.requirement, config);
      return { ok: true, data: result };
    }

    default:
      return { ok: false, error: `未知消息类型: ${message.type}` };
  }
}

// ============================================================
// Habit loop: daily review count, streak, and toolbar badge
// ============================================================
function localDate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function yesterday(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`);
  d.setDate(d.getDate() - 1);
  return localDate(d);
}

// Bump today's review count and roll the streak on the first review of a new day.
// Serialized so concurrent reviews can't clobber each other's read-modify-write.
// kind: 'vocab' | 'grammar' | 'sentence' — grammar/sentence reviews count
// toward 打卡 (count/streak) but NEVER touch newCount or reviewHistory, whose
// semantics (new-word quota, retention = c/(r−n)) are strictly vocab.
let reviewLock = Promise.resolve();
function recordReview(kind, isNew, correct) {
  const run = () => doRecordReview(kind, isNew, correct);
  reviewLock = reviewLock.then(run, run);
  return reviewLock;
}
async function doRecordReview(kind, isNew, correct) {
  const { dailyStats = {}, reviewHistory = {} } =
    await chrome.storage.local.get(['dailyStats', 'reviewHistory']);
  const today = localDate();
  let count = dailyStats.count || 0;
  let newCount = dailyStats.newCount || 0;
  let grammarCount = dailyStats.grammarCount || 0;
  let sentenceCount = dailyStats.sentenceCount || 0;
  let streak = dailyStats.streak || 0;
  if (dailyStats.day !== today) {
    streak = dailyStats.day === yesterday(today) ? streak + 1 : 1;
    count = 0;
    newCount = 0;
    grammarCount = 0;
    sentenceCount = 0;
  }
  count += 1;
  if (kind === 'grammar') {
    grammarCount += 1;
  } else if (kind === 'sentence') {
    sentenceCount += 1;
  } else {
    if (isNew) newCount += 1;

    // Per-day history (r = reviews, n = new words, c = mature-card correct answers).
    // Retention = c / (r - n): only already-learned cards count — a new word's
    // first grade isn't "retention". Kept ~400 days so the entry stays small.
    const day = reviewHistory[today] || { r: 0, n: 0, c: 0 };
    day.r += 1;
    if (isNew) day.n += 1;
    else if (correct) day.c = (day.c || 0) + 1;
    reviewHistory[today] = day;
    const cutoff = localDate(new Date(Date.now() - 400 * 86400000));
    for (const k of Object.keys(reviewHistory)) {
      if (k < cutoff) delete reviewHistory[k];
    }
  }

  await chrome.storage.local.set({
    dailyStats: { day: today, count, newCount, grammarCount, sentenceCount, streak },
    reviewHistory
  });
}

// Today's workload: due review cards plus the remaining new-word quota,
// plus due grammar points. "New" = never reviewed (last_reviewed IS NULL);
// new words no longer clog the due queue — they enter at dailyNewLimit per day.
async function getDueCounts(config) {
  const now = new Date().toISOString();
  const [rev, neu, gram, sentences] = await Promise.all([
    dbGetWords(config, { state: 'review', due: now, limit: 1 }),
    dbGetWords(config, { state: 'new', limit: 1 }),
    // tolerate a Worker without /grammar yet: degrade to vocab-only counts
    dbGetGrammarPoints(config, { due: now, limit: 1, slim: true }).catch(() => ({ total: 0 })),
    // sentence tables require an explicit migration; old Workers stay usable
    dbGetSentenceSkills(config, { due: now, limit: 1 }).catch(() => ({ total: 0 }))
  ]);
  const { dailyStats = {} } = await chrome.storage.local.get('dailyStats');
  const todayNew = dailyStats.day === localDate() ? (dailyStats.newCount || 0) : 0;
  const limit = parseInt(config.dailyNewLimit);
  const hasConfiguredLimit = Number.isFinite(limit) && limit > 0;
  const configuredNewLimit = hasConfiguredLimit ? limit : null;
  const quota = hasConfiguredLimit ? Math.max(0, limit - todayNew) : neu.total;
  const news = Math.min(neu.total, quota);
  const grammarDue = gram.total || 0;
  const sentenceDue = sentences.total || 0;
  return {
    reviews: rev.total,
    news,
    newAvailable: neu.total,
    todayNew,
    configuredNewLimit,
    grammarDue,
    sentenceDue,
    total: rev.total + news + grammarDue + sentenceDue
  };
}

// Once a day, at/after the chosen hour, notify if words are due and not yet reviewed today.
// Driven by the hourly `dueRefresh` alarm (chrome.alarms persists across SW restarts).
async function maybeReviewReminder() {
  try {
    if (!chrome.notifications) return;
    const config = await getConfig();
    if (config.reviewReminder !== 'on') return;
    if (!config.apiUrl || !config.apiToken || !config.userName) return;

    const hour = new Date().getHours();
    let h = parseInt(config.reminderHour, 10);
    if (Number.isNaN(h)) h = 20;              // don't let hour 0 fall into the falsy trap
    const target = Math.min(23, Math.max(0, h));
    if (hour < target) return;

    const today = localDate();
    const { lastReminderDay, dailyStats = {} } = await chrome.storage.local.get(['lastReminderDay', 'dailyStats']);
    if (lastReminderDay === today) return;                     // already reminded today
    if (dailyStats.day === today && (dailyStats.count || 0) > 0) return; // already reviewed today

    const { total } = await getDueCounts(config);
    if (!total) return;

    chrome.notifications.create('vm-review-reminder', {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: 'VocabMaster 复习提醒',
      message: `今日还有 ${total} 项学习任务，点击开始 →`,
      priority: 1
    });
    await chrome.storage.local.set({ lastReminderDay: today });
  } catch {
    // reminders are best-effort
  }
}

// Show the number of words due today on the toolbar icon.
async function updateBadge() {
  try {
    const config = await getConfig();
    if (!config.apiUrl || !config.apiToken || !config.userName) {
      chrome.action.setBadgeText({ text: '' });
      return;
    }
    const { total } = await getDueCounts(config);
    chrome.action.setBadgeBackgroundColor({ color: '#4A90D9' });
    chrome.action.setBadgeText({ text: total > 0 ? (total > 999 ? '999+' : String(total)) : '' });
  } catch {
    // network/config issues shouldn't surface on the icon
  }
}

// ============================================================
// Article close-reading helpers
// ============================================================
// Split a passage into chunks of at most `maxWords` words WITHOUT cutting
// sentences, capped at `maxChunks` (bounds token cost / long articles are
// truncated). Sentences longer than maxWords still land whole in one chunk.
function splitPassage(text, maxWords, maxChunks) {
  const sentences = String(text).replace(/\s+/g, ' ').trim().match(/[^.!?]+[.!?]*/g) || [];
  const chunks = [];
  let cur = '';
  let curWords = 0;
  for (const s of sentences) {
    const w = s.trim().split(/\s+/).length;
    if (cur && curWords + w > maxWords) {
      chunks.push(cur.trim());
      if (chunks.length >= maxChunks) return chunks;
      cur = '';
      curWords = 0;
    }
    cur += s;
    curWords += w;
  }
  if (cur.trim() && chunks.length < maxChunks) chunks.push(cur.trim());
  return chunks;
}

// ============================================================
// Enrich queue (alarm-driven, resumable)
// ============================================================
// Fetch Gemini data for one word and PATCH it, keeping existing values.
async function enrichOneWord(word, config, reform = false) {
  const data = await callGemini(word.word, word.context || '', config);
  const fields = reform
    // reform: keep the (correct) meaning, replace the memory aids with fresh ones
    ? {
        examples: data.examples || word.examples,
        synonyms: data.synonyms || null,
        root: data.root || null,
        mnemonic: data.mnemonic || null
      }
    // normal: only backfill what's missing
    : {
        phonetic: word.phonetic || data.phonetic,
        pos: word.pos || data.pos,
        translation: word.translation || data.translation,
        meaning_en: word.meaning_en || data.meaning_en,
        freq_rank: word.freq_rank || data.freq_rank,
        examples: data.examples || word.examples,
        synonyms: data.synonyms || null,
        root: data.root || null,
        mnemonic: data.mnemonic || null
      };
  await dbUpdateWord(word.id, fields, config);
  return fields;
}

// One queue tick: process up to 12 incomplete words (12 × 4s fits in the
// 1-minute alarm period). The remaining work is re-derived from the API each
// tick, so a killed service worker just resumes on the next alarm. Words that
// keep failing (3 attempts) are skipped so the queue always drains.
let enrichBusy = false;
async function processEnrichBatch() {
  if (enrichBusy) return;
  enrichBusy = true;
  try {
    const { enrichState } = await chrome.storage.local.get('enrichState');
    if (!enrichState) return;
    const config = await getConfig();
    if (!isConfigured(config)) return;

    let incomplete;
    try { incomplete = await dbGetIncompleteWords(config); } catch { return; } // network down → next tick
    const failed = enrichState.failed || {};
    const pending = incomplete.filter(w => (failed[w.id] || 0) < 3);

    if (pending.length === 0) {
      chrome.alarms?.clear('enrichTick');
      await chrome.storage.local.remove('enrichState');
      broadcast({
        type: 'ENRICH_PROGRESS',
        current: enrichState.total,
        total: enrichState.total,
        done: true,
        skipped: incomplete.length // words given up on after repeated failures
      });
      return;
    }

    // Fit ~48s of work into each 1-minute tick: 12 words on Gemini (4s pacing,
    // stays under its 15 req/min free tier), ~32 on looser providers (1.5s).
    const batchSize = Math.max(1, Math.floor(48000 / aiDelayMs(config)));
    const batch = pending.slice(0, batchSize);
    let done = Math.max(0, enrichState.total - pending.length);
    for (const word of batch) {
      broadcast({
        type: 'ENRICH_PROGRESS',
        current: Math.min(done + 1, enrichState.total),
        total: enrichState.total,
        word: word.word
      });
      try {
        await enrichOneWord(word, config);
        done++;
      } catch {
        failed[word.id] = (failed[word.id] || 0) + 1;
      }
      await new Promise(r => setTimeout(r, aiDelayMs(config))); // provider rate limit
    }
    await chrome.storage.local.set({ enrichState: { ...enrichState, done, failed } });
  } finally {
    enrichBusy = false;
  }
}

// ============================================================
// Grammar exercise backfill queue (alarm-driven, mirrors the enrich queue)
// ============================================================
// A saved grammar point starts with no exercises; this queue fills each
// point's pool in the background so reviews rarely have to generate live.
// Work is re-derived from the API each tick, so a killed service worker
// just resumes on the next alarm.
async function startGrammarGen() {
  // Preserve the accumulated 3-strike `failed` map: startGrammarGen fires on
  // every save AND every review that depletes a pool, so wiping it here would
  // reset the give-up counter and let an unproducible point retry forever.
  const { grammarGenState } = await chrome.storage.local.get('grammarGenState');
  await chrome.storage.local.set({
    grammarGenState: { active: true, failed: grammarGenState?.failed || {} }
  });
  chrome.alarms?.create('grammarGenTick', { periodInMinutes: 1 });
  processGrammarGenBatch(); // first batch immediately; the alarm continues it
}

// "Needs exercises" = fewer than 2 fresh (never served, never missed) entries.
// Also re-checked after reviews deplete a pool (PR2).
function grammarNeedsExercises(p) {
  return freshCount(p.exercises) < 2;
}

let grammarGenBusy = false;
async function processGrammarGenBatch() {
  if (grammarGenBusy) return;
  grammarGenBusy = true;
  try {
    const { grammarGenState } = await chrome.storage.local.get('grammarGenState');
    if (!grammarGenState) return;
    const config = await getConfig();
    if (!isConfigured(config)) return;

    let points;
    try { ({ data: points } = await dbGetGrammarPoints(config, { limit: 1000 })); }
    catch { return; } // network down → next tick
    const failed = grammarGenState.failed || {};
    const pending = points.filter(p => grammarNeedsExercises(p) && (failed[p.id] || 0) < 3);

    if (pending.length === 0) {
      chrome.alarms?.clear('grammarGenTick');
      await chrome.storage.local.remove('grammarGenState');
      return;
    }

    // Same pacing budget as the enrich queue: ~48s of work per 1-minute tick.
    const batchSize = Math.max(1, Math.floor(48000 / aiDelayMs(config)));
    for (const point of pending.slice(0, batchSize)) {
      try {
        const fresh = await callGrammarPointExercises(point, config);
        // Re-read the point so we merge onto its CURRENT pool, not the (up to
        // ~48s old) batch snapshot — a concurrent review may have flagged a 错题
        // meanwhile, which a snapshot-based overwrite would clobber.
        let current = point;
        try {
          const { data } = await dbGetGrammarPoints(config, { limit: 1000 });
          current = data.find(p => p.id === point.id) || point;
        } catch {}
        const merged = capExercisePool(current.exercises, fresh);
        if (!grammarNeedsExercises(current)) {
          // a concurrent write already filled the pool — nothing to do, no strike
        } else if (freshCount(merged) <= freshCount(current.exercises)) {
          // AI produced nothing usable (empty / all-deduped / typeless): count it
          // as a strike so the 3-strike skip still guarantees the queue drains.
          failed[point.id] = (failed[point.id] || 0) + 1;
        } else {
          await dbUpdateGrammarPoint(point.id, { exercises: merged }, config);
        }
      } catch {
        failed[point.id] = (failed[point.id] || 0) + 1;
      }
      await new Promise(r => setTimeout(r, aiDelayMs(config))); // provider rate limit
    }
    await chrome.storage.local.set({ grammarGenState: { ...grammarGenState, failed } });
  } finally {
    grammarGenBusy = false;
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

// Serialize every read-modify-write of the pendingSync queue: two concurrent
// offline saves (e.g. selection bubble + context menu) would otherwise both
// read the same base array and the second set() would drop the first's word.
let pendingSyncLock = Promise.resolve();
function withPendingSyncLock(fn) {
  const run = () => fn();
  pendingSyncLock = pendingSyncLock.then(run, run);
  return pendingSyncLock;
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
      await withPendingSyncLock(async () => {
        const { pendingSync = [] } = await chrome.storage.local.get('pendingSync');
        pendingSync.push({ ...wordData, _queuedAt: Date.now() });
        await chrome.storage.local.set({ pendingSync });
      });
      return { ok: true, offline: true };
    }
    return { ok: false, error: e.message };
  }
}

// flush only runs after a successful save, so the network is up; give up on an
// item that still keeps failing (e.g. bad data → persistent 500) instead of
// retrying it forever and silently on every future save
const MAX_SYNC_ATTEMPTS = 5;

function flushPendingSync(config) {
  // Under the same lock as the offline append, so a word queued mid-flush isn't
  // clobbered by the final set(remaining).
  return withPendingSyncLock(async () => {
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
  });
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

// Recently looked-up words (selection/manual translate), newest first, deduped
// by word. Distinct from the LRU cache: this is a user-facing "查词历史" list.
const HISTORY_MAX = 50;

async function recordTranslateHistory(data) {
  if (!data || !data.word) return;
  const { translateHistory = [] } = await chrome.storage.local.get('translateHistory');
  const word = String(data.word);
  const entry = {
    word,
    phonetic: data.phonetic || '',
    pos: data.pos || '',
    translation: data.translation || '',
    at: Date.now()
  };
  const next = [entry, ...translateHistory.filter(h => h.word.toLowerCase() !== word.toLowerCase())]
    .slice(0, HISTORY_MAX);
  await chrome.storage.local.set({ translateHistory: next });
}

// ============================================================
// Text-to-speech (fallback chain)
// ============================================================
// Both sources are unofficial free endpoints returning MP3. Youdao is first:
// its dictionary voices are real human recordings — much better than Google's
// synthesized voice for vocabulary study — and it's fast from China. Google
// Translate TTS is the fallback; if both fail the page uses speechSynthesis.
async function fetchMp3AsBase64(url) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`TTS ${resp.status}`);
  const bytes = new Uint8Array(await resp.arrayBuffer());
  // reject tiny/HTML error bodies (an endpoint may 200 with a non-audio page)
  const type = resp.headers.get('Content-Type') || '';
  if (bytes.length < 512 || /text|html|json/i.test(type)) throw new Error('TTS 非音频响应');
  let binary = '';
  const STEP = 0x8000;
  for (let i = 0; i < bytes.length; i += STEP) {
    binary += String.fromCharCode(...bytes.subarray(i, i + STEP));
  }
  return btoa(binary);
}

// type=2 → US pronunciation (type=1 is UK); works for words and whole sentences
function youdaoTTS(text) {
  return fetchMp3AsBase64(
    `https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(text)}&type=2`
  );
}

function googleTTS(text) {
  return fetchMp3AsBase64(
    `https://translate.google.com/translate_tts?ie=UTF-8&tl=en-US&client=tw-ob&q=${encodeURIComponent(text)}`
  );
}

async function fetchTTS(text) {
  for (const [source, fn] of [['youdao', youdaoTTS], ['google', googleTTS]]) {
    try {
      return { audio: await fn(text), source };
    } catch {
      // try the next source
    }
  }
  return null; // page falls back to speechSynthesis
}
