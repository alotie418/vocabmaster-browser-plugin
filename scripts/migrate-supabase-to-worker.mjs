// One-time migration: Supabase vocab table → VocabMaster Worker (D1)
// Preserves examples, context, mastery and created_at.
//
// Usage:
//   SUPA_URL=https://xxx.supabase.co \
//   SUPA_KEY=eyJ... \
//   USER_NAME=你的用户名 \
//   API_URL=https://vocabmaster-api.xxx.workers.dev \
//   API_TOKEN=你的令牌 \
//   node scripts/migrate-supabase-to-worker.mjs

const { SUPA_URL, SUPA_KEY, USER_NAME, API_URL, API_TOKEN } = process.env;

for (const [name, value] of Object.entries({ SUPA_URL, SUPA_KEY, USER_NAME, API_URL, API_TOKEN })) {
  if (!value) {
    console.error(`缺少环境变量 ${name}，用法见脚本头部注释`);
    process.exit(1);
  }
}

// Pull everything from Supabase, paginating past PostgREST's 1000-row cap
const all = [];
const PAGE = 1000;
for (let offset = 0; ; offset += PAGE) {
  const url = `${SUPA_URL}/rest/v1/vocab?user_id=eq.${encodeURIComponent(USER_NAME)}` +
    `&order=created_at.asc&limit=${PAGE}&offset=${offset}`;
  const resp = await fetch(url, {
    headers: { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}` }
  });
  if (!resp.ok) {
    console.error(`Supabase 读取失败: ${resp.status} ${await resp.text()}`);
    process.exit(1);
  }
  const page = await resp.json();
  all.push(...page);
  console.log(`已读取 ${all.length} 条...`);
  if (page.length < PAGE) break;
}

if (all.length === 0) {
  console.log('Supabase 中没有该用户的数据，无需迁移');
  process.exit(0);
}

// Push into the Worker in chunks; the (user_id, word) unique index dedupes re-runs
const words = all.map(w => ({
  word: w.word,
  phonetic: w.phonetic,
  pos: w.pos,
  translation: w.translation,
  meaning_en: w.meaning_en,
  examples: w.examples,
  context: w.context,
  freq_rank: w.freq_rank,
  mastery: w.mastery,
  created_at: w.created_at
}));

let saved = 0, skipped = 0;
for (let i = 0; i < words.length; i += 100) {
  const chunk = words.slice(i, i + 100);
  const resp = await fetch(`${API_URL.replace(/\/+$/, '')}/words/batch`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${API_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ user_id: USER_NAME, words: chunk })
  });
  if (!resp.ok) {
    console.error(`Worker 写入失败: ${resp.status} ${await resp.text()}`);
    process.exit(1);
  }
  const r = await resp.json();
  saved += r.saved;
  skipped += r.skipped;
  console.log(`已迁移 ${Math.min(i + 100, words.length)}/${words.length}（新增 ${saved}，跳过 ${skipped}）`);
}

console.log(`迁移完成：共 ${words.length} 条，新增 ${saved}，已存在跳过 ${skipped}`);
