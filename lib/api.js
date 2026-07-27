// VocabMaster data layer — talks to the Cloudflare Worker API (worker/src/index.js)
// backed by D1.
//
// All functions take the config object from lib/storage.js:
//   apiUrl   — Worker URL, e.g. https://vocabmaster-api.xxx.workers.dev
//   apiToken — must match the Worker's API_TOKEN secret
//   userName — used as user_id

async function apiRequest(config, path, { method = 'GET', body } = {}) {
  const base = config.apiUrl.replace(/\/+$/, '');
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      'Authorization': `Bearer ${config.apiToken}`,
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });

  let payload = null;
  try { payload = await response.json(); } catch {}

  if (!response.ok) {
    const err = new Error(payload?.error || `请求失败: ${response.status}`);
    // The Worker marks duplicates with code so the offline queue can drop them
    if (payload?.code) err.code = payload.code;
    throw err;
  }
  return payload;
}

async function dbSaveWord(wordData, config) {
  const resp = await apiRequest(config, '/words', {
    method: 'POST',
    body: { ...wordData, user_id: config.userName }
  });
  return resp.data;
}

async function dbGetWords(config, options = {}) {
  const params = new URLSearchParams({ user_id: config.userName });
  if (options.search) params.set('search', options.search);
  if (options.posFilter) params.set('pos', options.posFilter);
  if (options.freqFilter) params.set('freq', options.freqFilter);
  if (options.due) params.set('due', options.due); // ISO timestamp: only words due at/before it
  if (options.state) params.set('state', options.state); // 'new' | 'review' (Anki-style split)
  if (options.masteryFilter !== undefined && options.masteryFilter !== '') {
    params.set('mastery', options.masteryFilter);
  }
  if (options.tag) params.set('tag', options.tag);
  if (options.sort) params.set('sort', options.sort);
  if (options.limit) params.set('limit', options.limit);
  if (options.offset) params.set('offset', options.offset);
  const resp = await apiRequest(config, `/words?${params}`);
  return { data: resp.data, total: resp.total };
}

async function dbWordExists(word, config) {
  const params = new URLSearchParams({ user_id: config.userName, word });
  const resp = await apiRequest(config, `/words/exists?${params}`);
  return !!resp.exists;
}

async function dbUpdateWord(id, fields, config) {
  return apiRequest(config, `/words/${id}`, { method: 'PATCH', body: fields });
}

async function dbUpdateMastery(id, mastery, config) {
  return dbUpdateWord(id, { mastery }, config);
}

async function dbDeleteWord(id, config) {
  await apiRequest(config, `/words/${id}`, { method: 'DELETE' });
  return true;
}

async function dbBatchSave(words, config) {
  const resp = await apiRequest(config, '/words/batch', {
    method: 'POST',
    body: { user_id: config.userName, words }
  });
  return { saved: resp.saved, skipped: resp.skipped };
}

// Bulk operation on many words at once. action: 'delete' | 'tag' | 'untag' | 'reset'
async function dbBulkWords(ids, action, tag, config) {
  const resp = await apiRequest(config, '/words/bulk', {
    method: 'POST',
    body: { user_id: config.userName, ids, action, tag: tag || undefined }
  });
  return { changed: resp.changed };
}

async function dbDeleteAllWords(config) {
  const params = new URLSearchParams({ user_id: config.userName, all: 'true' });
  await apiRequest(config, `/words?${params}`, { method: 'DELETE' });
  return true;
}

async function dbGetIncompleteWords(config) {
  const params = new URLSearchParams({ user_id: config.userName });
  const resp = await apiRequest(config, `/words/incomplete?${params}`);
  return resp.data;
}

async function dbCheckConnection(config) {
  await apiRequest(config, '/health');
  return true;
}

// ---- Grammar-point library (grammar_points table) ----

// Batch save; duplicates are skipped server-side (unique per user, NOCASE).
// data returns the affected rows — saved AND deduped — so callers have ids.
async function dbSaveGrammarPoints(points, config) {
  const resp = await apiRequest(config, '/grammar', {
    method: 'POST',
    body: { user_id: config.userName, points }
  });
  return { saved: resp.saved, skipped: resp.skipped, data: resp.data };
}

async function dbGetGrammarPoints(config, options = {}) {
  const params = new URLSearchParams({ user_id: config.userName });
  if (options.due) params.set('due', options.due); // ISO: only points due at/before it
  if (options.sort) params.set('sort', options.sort);
  if (options.limit) params.set('limit', options.limit);
  if (options.offset) params.set('offset', options.offset);
  if (options.slim) params.set('slim', 'true'); // drop explanation/examples/exercises
  const resp = await apiRequest(config, `/grammar?${params}`);
  return { data: resp.data, total: resp.total };
}

async function dbUpdateGrammarPoint(id, fields, config) {
  return apiRequest(config, `/grammar/${id}`, { method: 'PATCH', body: fields });
}

async function dbDeleteGrammarPoint(id, config) {
  await apiRequest(config, `/grammar/${id}`, { method: 'DELETE' });
  return true;
}

// ---- First-class sentence library (one row per skill schedule) ----

async function dbSaveSentences(sentences, config) {
  const resp = await apiRequest(config, '/sentences', {
    method: 'POST',
    body: { user_id: config.userName, sentences }
  });
  return { saved: resp.saved, skipped: resp.skipped, data: resp.data };
}

async function dbGetSentenceSkills(config, options = {}) {
  const params = new URLSearchParams({ user_id: config.userName });
  if (options.due) params.set('due', options.due);
  if (options.skill) params.set('skill', options.skill);
  if (options.limit) params.set('limit', options.limit);
  if (options.offset) params.set('offset', options.offset);
  const resp = await apiRequest(config, `/sentences?${params}`);
  return { data: resp.data, total: resp.total };
}

async function dbUpdateSentenceSkill(id, skill, fields, config) {
  return apiRequest(config, `/sentences/${id}/skills/${skill}`, {
    method: 'PATCH',
    body: fields
  });
}

async function dbDeleteSentence(id, config) {
  await apiRequest(config, `/sentences/${id}`, { method: 'DELETE' });
  return true;
}

export {
  dbSaveWord, dbGetWords, dbWordExists, dbUpdateWord,
  dbUpdateMastery, dbDeleteWord, dbBatchSave, dbBulkWords,
  dbDeleteAllWords, dbGetIncompleteWords, dbCheckConnection,
  dbSaveGrammarPoints, dbGetGrammarPoints, dbUpdateGrammarPoint, dbDeleteGrammarPoint,
  dbSaveSentences, dbGetSentenceSkills, dbUpdateSentenceSkill, dbDeleteSentence
};
