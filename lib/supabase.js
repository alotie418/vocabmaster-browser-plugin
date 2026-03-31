function supaHeaders(apiKey) {
  return {
    'apikey': apiKey,
    'Authorization': `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    'Prefer': 'return=representation'
  };
}

async function supabaseSaveWord(wordData, config) {
  // Check for duplicate word
  const checkResp = await fetch(
    `${config.supaUrl}/rest/v1/vocab?user_id=eq.${encodeURIComponent(config.userName)}&word=ilike.${encodeURIComponent(wordData.word)}&select=id,word&limit=1`,
    { method: 'GET', headers: supaHeaders(config.supaKey) }
  );
  if (checkResp.ok) {
    const existing = await checkResp.json();
    if (existing.length > 0) {
      throw new Error(`「${wordData.word}」已在词库中，无需重复添加`);
    }
  }

  const payload = {
    user_id: config.userName,
    word: wordData.word,
    phonetic: wordData.phonetic || null,
    pos: wordData.pos || null,
    translation: wordData.translation || null,
    meaning_en: wordData.meaning_en || null,
    examples: wordData.examples || null,
    context: wordData.context || null,
    freq_rank: wordData.freq_rank || null,
    mastery: 0
  };

  const response = await fetch(`${config.supaUrl}/rest/v1/vocab`, {
    method: 'POST',
    headers: supaHeaders(config.supaKey),
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`保存失败: ${response.status} ${err}`);
  }

  return await response.json();
}

async function supabaseGetWords(config, options = {}) {
  const params = new URLSearchParams();
  params.set('user_id', `eq.${config.userName}`);

  if (options.search) {
    params.set('word', `ilike.*${options.search}*`);
  }

  if (options.posFilter) {
    params.set('pos', `ilike.*${options.posFilter}*`);
  }

  if (options.freqFilter) {
    if (options.freqFilter === 'high') {
      params.set('freq_rank', 'lte.3');
    } else if (options.freqFilter === 'medium') {
      params.set('and', '(freq_rank.gte.4,freq_rank.lte.6)');
    } else if (options.freqFilter === 'low') {
      params.set('freq_rank', 'gte.7');
    }
  }

  if (options.sort) {
    params.set('order', options.sort);
  } else {
    params.set('order', 'created_at.desc');
  }

  if (options.limit) {
    params.set('limit', options.limit);
  }

  if (options.offset) {
    params.set('offset', options.offset);
  }

  const response = await fetch(`${config.supaUrl}/rest/v1/vocab?${params}`, {
    method: 'GET',
    headers: {
      ...supaHeaders(config.supaKey),
      'Prefer': 'count=exact'
    }
  });

  if (!response.ok) {
    throw new Error(`获取失败: ${response.status}`);
  }

  const data = await response.json();
  const total = response.headers.get('content-range')?.split('/')?.[1] || data.length;

  // Diagnose empty results: could be RLS blocking SELECT
  let rlsWarning = false;
  if (data.length === 0) {
    try {
      // Try a count query without user_id filter to see if any rows exist at all
      const countResp = await fetch(`${config.supaUrl}/rest/v1/vocab?select=count`, {
        method: 'HEAD',
        headers: {
          'apikey': config.supaKey,
          'Authorization': `Bearer ${config.supaKey}`,
          'Prefer': 'count=exact'
        }
      });
      const range = countResp.headers.get('content-range');
      const totalInTable = range ? parseInt(range.split('/')[1]) : -1;
      // If HEAD also returns 0 or can't get count, RLS is likely blocking reads
      if (totalInTable === 0 || totalInTable === -1) {
        rlsWarning = true;
      }
    } catch {
      rlsWarning = true;
    }
  }

  return { data, total: parseInt(total), rlsWarning };
}

async function supabaseUpdateWord(id, fields, config) {
  const response = await fetch(`${config.supaUrl}/rest/v1/vocab?id=eq.${id}`, {
    method: 'PATCH',
    headers: supaHeaders(config.supaKey),
    body: JSON.stringify(fields)
  });

  if (!response.ok) {
    throw new Error(`更新失败: ${response.status}`);
  }

  return await response.json();
}

async function supabaseGetIncompleteWords(config) {
  // Get words missing translation or meaning_en or examples
  const response = await fetch(
    `${config.supaUrl}/rest/v1/vocab?user_id=eq.${config.userName}&or=(translation.is.null,meaning_en.is.null,examples.is.null)&order=created_at.desc`,
    { method: 'GET', headers: supaHeaders(config.supaKey) }
  );
  if (!response.ok) throw new Error(`查询失败: ${response.status}`);
  return await response.json();
}

async function supabaseUpdateMastery(id, mastery, config) {
  const response = await fetch(`${config.supaUrl}/rest/v1/vocab?id=eq.${id}`, {
    method: 'PATCH',
    headers: supaHeaders(config.supaKey),
    body: JSON.stringify({ mastery })
  });

  if (!response.ok) {
    throw new Error(`更新失败: ${response.status}`);
  }

  return await response.json();
}

async function supabaseDeleteWord(id, config) {
  const response = await fetch(`${config.supaUrl}/rest/v1/vocab?id=eq.${id}`, {
    method: 'DELETE',
    headers: supaHeaders(config.supaKey)
  });

  if (!response.ok) {
    throw new Error(`删除失败: ${response.status}`);
  }

  return true;
}

async function supabaseBatchSave(words, config) {
  // Get existing words to deduplicate
  const existResp = await fetch(
    `${config.supaUrl}/rest/v1/vocab?user_id=eq.${config.userName}&select=word`,
    { method: 'GET', headers: supaHeaders(config.supaKey) }
  );
  const existing = existResp.ok ? await existResp.json() : [];
  const existingSet = new Set(existing.map(w => w.word.toLowerCase()));

  const newWords = words.filter(w => !existingSet.has(w.word.toLowerCase()));
  if (newWords.length === 0) {
    return { saved: 0, skipped: words.length };
  }

  const payload = newWords.map(w => ({
    user_id: config.userName,
    word: w.word,
    phonetic: w.phonetic || null,
    pos: w.pos || null,
    translation: w.translation || null,
    meaning_en: w.meaning_en || null,
    examples: w.examples || null,
    context: w.context || null,
    freq_rank: w.freq_rank ? parseInt(w.freq_rank) : null,
    mastery: w.mastery ? parseInt(w.mastery) : 0
  }));

  const response = await fetch(`${config.supaUrl}/rest/v1/vocab`, {
    method: 'POST',
    headers: supaHeaders(config.supaKey),
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`批量保存失败: ${response.status} ${err}`);
  }

  return { saved: newWords.length, skipped: words.length - newWords.length };
}

async function supabaseDeleteAllWords(config) {
  const response = await fetch(
    `${config.supaUrl}/rest/v1/vocab?user_id=eq.${config.userName}`,
    { method: 'DELETE', headers: supaHeaders(config.supaKey) }
  );
  if (!response.ok) throw new Error(`清空失败: ${response.status}`);
  return true;
}

async function supabaseCheckConnection(config) {
  const response = await fetch(`${config.supaUrl}/rest/v1/vocab?select=id&limit=1`, {
    method: 'GET',
    headers: supaHeaders(config.supaKey)
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`${response.status} ${text}`);
  }
  return true;
}

export {
  supabaseSaveWord, supabaseGetWords, supabaseUpdateWord,
  supabaseUpdateMastery, supabaseDeleteWord, supabaseBatchSave,
  supabaseDeleteAllWords, supabaseGetIncompleteWords, supabaseCheckConnection
};
