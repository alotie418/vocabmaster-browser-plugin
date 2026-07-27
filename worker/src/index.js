// VocabMaster API — Cloudflare Worker + D1
// Every request must carry `Authorization: Bearer <API_TOKEN>`
// (set the secret with `npx wrangler secret put API_TOKEN`).
// The vocab table has a UNIQUE index on (user_id, word COLLATE NOCASE),
// so duplicate protection is enforced by the database itself.

const RESPONSE_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type'
};

const WORD_FIELDS = [
  'word', 'phonetic', 'pos', 'translation', 'meaning_en',
  'examples', 'context', 'freq_rank', 'mastery',
  // spaced-repetition scheduling
  'due_date', 'interval', 'ease', 'reps', 'lapses', 'last_reviewed',
  // 1 once the word has been correctly produced (spell/dict/pronounce); gates 已掌握
  'produced',
  // free-text personal note (flat column; PATCH-only, never inserted)
  'note',
  // organization: delimiter-wrapped tag string, e.g. '|work|toefl|'
  'tags'
];

// PATCH whitelist for grammar_points (id/user_id/created_at stay immutable)
const GRAMMAR_FIELDS = [
  'point', 'topic', 'explanation', 'examples', 'exercises', 'source',
  'due_date', 'interval', 'ease', 'reps', 'lapses', 'last_reviewed',
  'produced', 'mastery'
];

const GRAMMAR_SORTS = {
  'due_date.asc': 'due_date ASC',
  'created_at.desc': 'created_at DESC'
};

const SENTENCE_SKILL_FIELDS = [
  'due_date', 'interval', 'ease', 'reps', 'lapses', 'last_reviewed',
  'produced', 'mastery'
];

// Whitelist so the sort parameter can never inject SQL
const SORTS = {
  'created_at.desc': 'created_at DESC',
  'created_at.asc': 'created_at ASC',
  'word.asc': 'word COLLATE NOCASE ASC',
  'mastery.asc': 'mastery ASC',
  'freq_rank.desc': 'freq_rank DESC',
  'due_date.asc': 'due_date ASC',
  'lapses.desc': 'lapses DESC'
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: RESPONSE_HEADERS });
}

// examples and notes are stored as JSON text in D1; the API speaks structured data.
// notes packs the enrichment fields (synonyms/root/mnemonic) into one column so
// they can be added without a schema change per field.
function rowToWord(row) {
  if (!row) return row;
  let examples = null;
  if (row.examples) {
    try { examples = JSON.parse(row.examples); } catch { examples = null; }
  }
  let notes = {};
  if (row.notes) {
    try { notes = JSON.parse(row.notes) || {}; } catch { notes = {}; }
  }
  const { notes: _raw, ...rest } = row;
  return {
    ...rest,
    examples,
    synonyms: notes.synonyms || null,
    root: notes.root || null,
    mnemonic: notes.mnemonic || null,
    tags: row.tags ? row.tags.split('|').filter(Boolean) : []
  };
}

function normalizeExamples(examples) {
  if (!examples) return null;
  if (typeof examples === 'string') return examples || null;
  // An empty array means "no examples" — store NULL so /words/incomplete
  // and the enrich flow treat the word as still missing data
  if (Array.isArray(examples) && examples.length === 0) return null;
  return JSON.stringify(examples);
}

// Tag chars to strip: the '|' delimiter and the LIKE wildcards '%' '_', plus ','.
function sanitizeTag(t) {
  return String(t || '').trim().replace(/[|%_,]/g, '').slice(0, 30);
}
// Normalize an array/string of tags to the stored '|a|b|' form (null if empty).
// Case-insensitive dedup, first-seen casing preserved.
function normalizeTags(tags) {
  const list = typeof tags === 'string' ? tags.split(/[|,]/) : (Array.isArray(tags) ? tags : []);
  const out = [];
  const seen = new Set();
  for (const t of list) {
    const s = sanitizeTag(t);
    const key = s.toLowerCase();
    if (s && !seen.has(key)) { seen.add(key); out.push(s); }
  }
  return out.length ? '|' + out.join('|') + '|' : null;
}

// examples/exercises on grammar_points are JSON text; the API speaks arrays.
function grammarRowToPoint(row) {
  if (!row) return row;
  const out = { ...row };
  for (const key of ['examples', 'exercises']) {
    if (key in out && out[key]) {
      try { out[key] = JSON.parse(out[key]); } catch { out[key] = null; }
    }
  }
  return out;
}

// Store arrays/objects as JSON text, keep NULL for empty (so "no exercises yet"
// is distinguishable from an empty pool).
function normalizeJsonCol(v) {
  if (v == null) return null;
  if (typeof v === 'string') return v || null;
  if (Array.isArray(v) && v.length === 0) return null;
  return JSON.stringify(v);
}

// Pack enrichment fields into the notes JSON column (null if all empty)
function packNotes(w) {
  const syn = Array.isArray(w.synonyms) ? w.synonyms.filter(Boolean) : [];
  const root = (w.root || '').trim();
  const mnemonic = (w.mnemonic || '').trim();
  const notes = {};
  if (syn.length) notes.synonyms = syn;
  if (root) notes.root = root;
  if (mnemonic) notes.mnemonic = mnemonic;
  return Object.keys(notes).length ? JSON.stringify(notes) : null;
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: RESPONSE_HEADERS });
    }

    const auth = request.headers.get('Authorization') || '';
    if (!env.API_TOKEN || auth !== `Bearer ${env.API_TOKEN}`) {
      return json({ error: '未授权：API Token 错误或缺失' }, 401);
    }

    try {
      return await route(request, env);
    } catch (e) {
      return json({ error: e.message || String(e) }, 500);
    }
  }
};

async function route(request, env) {
  const db = env.DB;
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;

  if (path === '/health' && method === 'GET') {
    await db.prepare('SELECT 1').first();
    return json({ ok: true });
  }

  if (path === '/words' && method === 'GET') {
    const userId = url.searchParams.get('user_id');
    if (!userId) return json({ error: '缺少 user_id' }, 400);

    const where = ['user_id = ?'];
    const params = [userId];

    const search = url.searchParams.get('search');
    if (search) {
      where.push('word LIKE ?');
      params.push(`%${search}%`);
    }
    const pos = url.searchParams.get('pos');
    if (pos) {
      where.push('pos LIKE ?');
      params.push(`%${pos}%`);
    }
    const freq = url.searchParams.get('freq');
    if (freq === 'high') where.push('freq_rank <= 3');
    else if (freq === 'medium') where.push('freq_rank BETWEEN 4 AND 6');
    else if (freq === 'low') where.push('freq_rank >= 7');

    // due=<ISO timestamp> → only words scheduled at/before that moment (today's review queue)
    const due = url.searchParams.get('due');
    if (due) {
      where.push('due_date <= ?');
      params.push(due);
    }
    // state=new|review → Anki-style split: a word is "new" until its first review
    const state = url.searchParams.get('state');
    if (state === 'new') where.push('last_reviewed IS NULL');
    else if (state === 'review') where.push('last_reviewed IS NOT NULL');
    // mastery=0|1|2 → filter by derived mastery level
    const masteryParam = url.searchParams.get('mastery');
    if (['0', '1', '2'].includes(masteryParam)) {
      where.push('mastery = ?');
      params.push(parseInt(masteryParam));
    }
    // tag=<name> → only words carrying that tag (delimiter-wrapped LIKE)
    const rawTag = url.searchParams.get('tag');
    if (rawTag) {
      const tag = sanitizeTag(rawTag);
      // a requested-but-invalid tag (e.g. only wildcards) must narrow to nothing, not no-op
      if (tag) { where.push('tags LIKE ?'); params.push('%|' + tag + '|%'); }
      else where.push('0');
    }

    const whereSql = where.join(' AND ');
    const orderBy = SORTS[url.searchParams.get('sort')] || SORTS['created_at.desc'];
    const limit = Math.min(parseInt(url.searchParams.get('limit')) || 5000, 5000);
    const offset = parseInt(url.searchParams.get('offset')) || 0;

    const countRow = await db.prepare(`SELECT COUNT(*) AS total FROM vocab WHERE ${whereSql}`)
      .bind(...params).first();
    const { results } = await db.prepare(
      `SELECT * FROM vocab WHERE ${whereSql} ORDER BY ${orderBy} LIMIT ${limit} OFFSET ${offset}`
    ).bind(...params).all();

    return json({ data: results.map(rowToWord), total: countRow.total });
  }

  if (path === '/words/exists' && method === 'GET') {
    const userId = url.searchParams.get('user_id');
    const word = url.searchParams.get('word');
    if (!userId || !word) return json({ error: '缺少 user_id 或 word' }, 400);
    const row = await db.prepare(
      'SELECT id FROM vocab WHERE user_id = ? AND word = ? COLLATE NOCASE LIMIT 1'
    ).bind(userId, word).first();
    return json({ exists: !!row });
  }

  if (path === '/words/incomplete' && method === 'GET') {
    const userId = url.searchParams.get('user_id');
    if (!userId) return json({ error: '缺少 user_id' }, 400);
    const { results } = await db.prepare(
      `SELECT * FROM vocab WHERE user_id = ?
       AND (translation IS NULL OR meaning_en IS NULL OR examples IS NULL)
       ORDER BY created_at DESC`
    ).bind(userId).all();
    return json({ data: results.map(rowToWord) });
  }

  if (path === '/words' && method === 'POST') {
    const w = await request.json();
    if (!w.user_id || !w.word) return json({ error: '缺少 user_id 或 word' }, 400);

    const id = crypto.randomUUID();
    // INSERT OR IGNORE + the unique index → detect duplicates by rows changed,
    // never by matching D1's error text (which could change or be localized)
    const res = await insertStmt(db, true).bind(...insertValues(id, w)).run();
    if (res.meta.changes === 0) {
      return json({ error: `「${w.word}」已在词库中，无需重复添加`, code: 'DUPLICATE' }, 409);
    }
    const created = await db.prepare('SELECT * FROM vocab WHERE id = ?').bind(id).first();
    return json({ data: rowToWord(created) }, 201);
  }

  if (path === '/words/batch' && method === 'POST') {
    const { user_id, words } = await request.json();
    if (!user_id || !Array.isArray(words)) return json({ error: '缺少 user_id 或 words' }, 400);

    // INSERT OR IGNORE + the unique index → case-insensitive dedup in one round trip
    const stmt = insertStmt(db, true);
    let saved = 0;
    for (let i = 0; i < words.length; i += 50) {
      const chunk = words.slice(i, i + 50).filter(w => w && w.word);
      if (chunk.length === 0) continue;
      const results = await db.batch(
        chunk.map(w => stmt.bind(...insertValues(crypto.randomUUID(), { ...w, user_id })))
      );
      results.forEach(r => { if (r.meta.changes > 0) saved++; });
    }
    return json({ saved, skipped: words.length - saved });
  }

  if (path === '/words/bulk' && method === 'POST') {
    const { user_id, ids, action, tag } = await request.json();
    if (!user_id || !Array.isArray(ids) || ids.length === 0) {
      return json({ error: '缺少 user_id 或 ids' }, 400);
    }
    if (!['delete', 'tag', 'untag', 'reset'].includes(action)) {
      return json({ error: `未知操作: ${action}` }, 400);
    }
    const t = sanitizeTag(tag);
    if ((action === 'tag' || action === 'untag') && !t) {
      return json({ error: '缺少有效的 tag' }, 400);
    }

    const stmtFor = (id) => {
      if (action === 'delete') {
        return db.prepare('DELETE FROM vocab WHERE id = ? AND user_id = ?').bind(id, user_id);
      }
      if (action === 'reset') {
        // back to "new": due now, no schedule, no review history (lapses kept as record)
        return db.prepare(
          `UPDATE vocab SET "interval" = 0, reps = 0, mastery = 0, ease = 2.5,
           due_date = ?, last_reviewed = NULL WHERE id = ? AND user_id = ?`
        ).bind(new Date().toISOString(), id, user_id);
      }
      if (action === 'tag') {
        // append to the '|a|b|' string only when not already present (LIKE is case-insensitive)
        return db.prepare(
          `UPDATE vocab SET tags = COALESCE(tags, '|') || ? || '|'
           WHERE id = ? AND user_id = ? AND (tags IS NULL OR tags NOT LIKE ?)`
        ).bind(t, id, user_id, `%|${t}|%`);
      }
      // untag: strip '|t|' back to '|'; a now-empty '|' collapses to NULL
      return db.prepare(
        `UPDATE vocab SET tags = NULLIF(REPLACE(tags, ?, '|'), '|')
         WHERE id = ? AND user_id = ? AND tags LIKE ?`
      ).bind(`|${t}|`, id, user_id, `%|${t}|%`);
    };

    let changed = 0;
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50).filter(x => typeof x === 'string');
      if (chunk.length === 0) continue;
      const results = await db.batch(chunk.map(stmtFor));
      results.forEach(r => { changed += r.meta.changes || 0; });
    }
    return json({ ok: true, changed });
  }

  const idMatch = path.match(/^\/words\/([0-9a-fA-F-]{36})$/);

  if (idMatch && method === 'PATCH') {
    const fields = await request.json();
    const sets = [];
    const params = [];
    for (const key of WORD_FIELDS) {
      if (key in fields) {
        // quote the identifier so reserved-ish names like "interval" are safe
        sets.push(`"${key}" = ?`);
        params.push(
          key === 'examples' ? normalizeExamples(fields.examples)
            : key === 'tags' ? normalizeTags(fields.tags)
              : fields[key]
        );
      }
    }
    // Enrichment lives in the packed notes column (not a flat field). Rewrite it
    // atomically when any enrichment field is present — lets ENRICH backfill it.
    if ('synonyms' in fields || 'root' in fields || 'mnemonic' in fields) {
      sets.push('notes = ?');
      params.push(packNotes(fields));
    }
    if (sets.length === 0) return json({ error: '没有可更新的字段' }, 400);
    params.push(idMatch[1]);
    const res = await db.prepare(`UPDATE vocab SET ${sets.join(', ')} WHERE id = ?`)
      .bind(...params).run();
    if (res.meta.changes === 0) return json({ error: '未找到该单词' }, 404);
    return json({ ok: true });
  }

  if (idMatch && method === 'DELETE') {
    const res = await db.prepare('DELETE FROM vocab WHERE id = ?').bind(idMatch[1]).run();
    if (res.meta.changes === 0) return json({ error: '未找到该单词' }, 404);
    return json({ ok: true });
  }

  if (path === '/words' && method === 'DELETE') {
    const userId = url.searchParams.get('user_id');
    // Explicit all=true guard so a buggy call can't silently wipe the library
    if (!userId || url.searchParams.get('all') !== 'true') {
      return json({ error: '清空词库需要 user_id 和 all=true' }, 400);
    }
    const res = await db.prepare('DELETE FROM vocab WHERE user_id = ?').bind(userId).run();
    return json({ ok: true, deleted: res.meta.changes });
  }

  // ---- Grammar-point library (grammar_points) ----

  if (path === '/grammar' && method === 'GET') {
    const userId = url.searchParams.get('user_id');
    if (!userId) return json({ error: '缺少 user_id' }, 400);

    const where = ['user_id = ?'];
    const params = [userId];
    const due = url.searchParams.get('due');
    if (due) {
      where.push('due_date <= ?');
      params.push(due);
    }

    const whereSql = where.join(' AND ');
    const orderBy = GRAMMAR_SORTS[url.searchParams.get('sort')] || GRAMMAR_SORTS['created_at.desc'];
    const limit = Math.min(parseInt(url.searchParams.get('limit')) || 1000, 1000);
    const offset = parseInt(url.searchParams.get('offset')) || 0;
    // slim: drop the big text/JSON columns — enough for counts, maps, and lists
    const cols = url.searchParams.get('slim') === 'true'
      ? `id, user_id, point, topic, source, created_at, due_date, "interval",
         ease, reps, lapses, last_reviewed, produced, mastery`
      : '*';

    const countRow = await db.prepare(`SELECT COUNT(*) AS total FROM grammar_points WHERE ${whereSql}`)
      .bind(...params).first();
    const { results } = await db.prepare(
      `SELECT ${cols} FROM grammar_points WHERE ${whereSql} ORDER BY ${orderBy} LIMIT ${limit} OFFSET ${offset}`
    ).bind(...params).all();

    return json({ data: results.map(grammarRowToPoint), total: countRow.total });
  }

  if (path === '/grammar' && method === 'POST') {
    const { user_id, points } = await request.json();
    if (!user_id || !Array.isArray(points)) return json({ error: '缺少 user_id 或 points' }, 400);

    const clean = points
      .filter(p => p && typeof p.point === 'string' && p.point.trim())
      .slice(0, 50)
      .map(p => ({
        point: p.point.trim().slice(0, 80),
        topic: (p.topic || '').trim().slice(0, 32) || null,
        explanation: p.explanation || null,
        examples: normalizeJsonCol(p.examples),
        exercises: normalizeJsonCol(p.exercises),
        source: (p.source || '').slice(0, 20) || null
      }));
    if (clean.length === 0) return json({ error: '没有有效的语法点' }, 400);

    // INSERT OR IGNORE + the unique index → case-insensitive dedup; a new point
    // is due immediately (due_date = created_at), same convention as vocab.
    const now = new Date().toISOString();
    const stmt = db.prepare(
      `INSERT OR IGNORE INTO grammar_points
       (id, user_id, point, topic, explanation, examples, exercises, source, created_at, due_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const results = await db.batch(clean.map(p => stmt.bind(
      crypto.randomUUID(), user_id, p.point, p.topic, p.explanation,
      p.examples, p.exercises, p.source, now, now
    )));
    const saved = results.filter(r => r.meta.changes > 0).length;

    // Return the affected rows (saved AND deduped) so the client immediately
    // has ids — e.g. to attach a missed exercise right after a one-tap save.
    const names = clean.map(p => p.point);
    const { results: rows } = await db.prepare(
      `SELECT * FROM grammar_points WHERE user_id = ?
       AND point COLLATE NOCASE IN (${names.map(() => '?').join(',')})`
    ).bind(user_id, ...names).all();

    return json({ saved, skipped: clean.length - saved, data: rows.map(grammarRowToPoint) });
  }

  const grammarIdMatch = path.match(/^\/grammar\/([0-9a-fA-F-]{36})$/);

  if (grammarIdMatch && method === 'PATCH') {
    const fields = await request.json();
    const sets = [];
    const params = [];
    for (const key of GRAMMAR_FIELDS) {
      if (key in fields) {
        // quote the identifier so reserved-ish names like "interval" are safe
        sets.push(`"${key}" = ?`);
        params.push(
          key === 'examples' || key === 'exercises'
            ? normalizeJsonCol(fields[key])
            : fields[key]
        );
      }
    }
    if (sets.length === 0) return json({ error: '没有可更新的字段' }, 400);
    params.push(grammarIdMatch[1]);
    const res = await db.prepare(`UPDATE grammar_points SET ${sets.join(', ')} WHERE id = ?`)
      .bind(...params).run();
    if (res.meta.changes === 0) return json({ error: '未找到该语法点' }, 404);
    return json({ ok: true });
  }

  if (grammarIdMatch && method === 'DELETE') {
    const res = await db.prepare('DELETE FROM grammar_points WHERE id = ?')
      .bind(grammarIdMatch[1]).run();
    if (res.meta.changes === 0) return json({ error: '未找到该语法点' }, 404);
    return json({ ok: true });
  }

  // ---- First-class sentence library + independent skill schedules ----

  if (path === '/sentences' && method === 'GET') {
    const userId = url.searchParams.get('user_id');
    if (!userId) return json({ error: '缺少 user_id' }, 400);

    const where = ['s.user_id = ?'];
    const params = [userId];
    const due = url.searchParams.get('due');
    if (due) {
      where.push('k.due_date <= ?');
      params.push(due);
    }
    const skill = url.searchParams.get('skill');
    if (['reconstruct', 'dictation'].includes(skill)) {
      where.push('k.skill = ?');
      params.push(skill);
    }
    const whereSql = where.join(' AND ');
    const limit = Math.min(parseInt(url.searchParams.get('limit')) || 500, 1000);
    const offset = parseInt(url.searchParams.get('offset')) || 0;

    const count = await db.prepare(
      `SELECT COUNT(*) AS total
       FROM sentences s JOIN sentence_skills k ON k.sentence_id = s.id
       WHERE ${whereSql}`
    ).bind(...params).first();
    const { results } = await db.prepare(
      `SELECT s.id, s.user_id, s.text, s.translation, s.source, s.created_at,
              k.skill, k.due_date, k."interval", k.ease, k.reps, k.lapses,
              k.last_reviewed, k.produced, k.mastery
       FROM sentences s JOIN sentence_skills k ON k.sentence_id = s.id
       WHERE ${whereSql}
       ORDER BY k.due_date ASC, s.created_at ASC
       LIMIT ${limit} OFFSET ${offset}`
    ).bind(...params).all();
    return json({ data: results, total: count.total });
  }

  if (path === '/sentences' && method === 'POST') {
    const { user_id, sentences: input } = await request.json();
    if (!user_id || !Array.isArray(input)) {
      return json({ error: '缺少 user_id 或 sentences' }, 400);
    }

    const clean = [];
    const seen = new Set();
    for (const item of input.slice(0, 50)) {
      const text = String(item?.text || '').trim().replace(/\s+/g, ' ').slice(0, 1500);
      const key = text.toLowerCase();
      if (!text || seen.has(key)) continue;
      seen.add(key);
      clean.push({
        id: crypto.randomUUID(),
        text,
        translation: String(item?.translation || '').trim().slice(0, 1500) || null,
        source: String(item?.source || '').trim().slice(0, 30) || null
      });
    }
    if (clean.length === 0) return json({ error: '没有有效的句子' }, 400);

    const now = new Date().toISOString();
    const insertSentence = db.prepare(
      `INSERT OR IGNORE INTO sentences
       (id, user_id, text, translation, source, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    const insertResults = await db.batch(clean.map(item => insertSentence.bind(
      item.id, user_id, item.text, item.translation, item.source, now
    )));
    const saved = insertResults.filter(result => result.meta.changes > 0).length;

    const names = clean.map(item => item.text);
    const { results: rows } = await db.prepare(
      `SELECT id, text FROM sentences WHERE user_id = ?
       AND text COLLATE NOCASE IN (${names.map(() => '?').join(',')})`
    ).bind(user_id, ...names).all();

    const insertSkill = db.prepare(
      `INSERT OR IGNORE INTO sentence_skills
       (sentence_id, user_id, skill, due_date)
       VALUES (?, ?, ?, ?)`
    );
    await db.batch(rows.flatMap(row => [
      insertSkill.bind(row.id, user_id, 'reconstruct', now),
      insertSkill.bind(row.id, user_id, 'dictation', now)
    ]));

    return json({
      saved,
      skipped: clean.length - saved,
      data: rows.map(row => ({ id: row.id, text: row.text }))
    });
  }

  const sentenceSkillMatch =
    path.match(/^\/sentences\/([0-9a-fA-F-]{36})\/skills\/(reconstruct|dictation)$/);
  if (sentenceSkillMatch && method === 'PATCH') {
    const fields = await request.json();
    const sets = [];
    const params = [];
    for (const key of SENTENCE_SKILL_FIELDS) {
      if (key in fields) {
        sets.push(`"${key}" = ?`);
        params.push(fields[key]);
      }
    }
    if (sets.length === 0) return json({ error: '没有可更新的字段' }, 400);
    params.push(sentenceSkillMatch[1], sentenceSkillMatch[2]);
    const result = await db.prepare(
      `UPDATE sentence_skills SET ${sets.join(', ')}
       WHERE sentence_id = ? AND skill = ?`
    ).bind(...params).run();
    if (result.meta.changes === 0) return json({ error: '未找到该句子练习' }, 404);
    return json({ ok: true });
  }

  const sentenceIdMatch = path.match(/^\/sentences\/([0-9a-fA-F-]{36})$/);
  if (sentenceIdMatch && method === 'DELETE') {
    await db.prepare('DELETE FROM sentence_skills WHERE sentence_id = ?')
      .bind(sentenceIdMatch[1]).run();
    const result = await db.prepare('DELETE FROM sentences WHERE id = ?')
      .bind(sentenceIdMatch[1]).run();
    if (result.meta.changes === 0) return json({ error: '未找到该句子' }, 404);
    return json({ ok: true });
  }

  return json({ error: `未知接口: ${method} ${path}` }, 404);
}

function insertStmt(db, orIgnore = false) {
  return db.prepare(
    `INSERT ${orIgnore ? 'OR IGNORE ' : ''}INTO vocab
     (id, user_id, word, phonetic, pos, translation, meaning_en, examples, context, freq_rank, mastery, created_at,
      due_date, "interval", ease, reps, lapses, last_reviewed, produced, notes, tags)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
}

// These mirror lib/srs.js so mastery stays derived from the schedule. Kept in
// sync by hand — the Worker bundles only worker/src, so it can't import lib/.
// 已掌握 (2) needs a long interval AND at least one verified production; recognition
// alone caps at 学习中 (1).
function masteryFor(interval, produced) {
  if (interval === 0) return 0;
  if (interval < 7) return 1;
  return produced ? 2 : 1;
}
// A word imported/migrated with a mastery but no schedule: seed a plausible one
// so it isn't dumped straight into today's queue as if never learned.
function seedFromMastery(m) {
  const n = m != null ? parseInt(m) : 0;
  if (n >= 2) return { interval: 7, reps: 2 };
  if (n === 1) return { interval: 1, reps: 1 };
  return { interval: 0, reps: 0 };
}
function addDays(iso, days) {
  const d = new Date(iso);
  d.setDate(d.getDate() + days);
  return d.toISOString();
}

function insertValues(id, w) {
  const createdAt = w.created_at || new Date().toISOString();
  // Prefer an explicit SRS interval; otherwise derive one from an imported mastery.
  const seed = seedFromMastery(w.mastery);
  const interval = w.interval != null ? Math.max(0, parseInt(w.interval)) : seed.interval;
  const reps = w.reps != null ? parseInt(w.reps) : seed.reps;
  // produced: explicit flag wins; otherwise an import claiming 已掌握 (mastery≥2)
  // is taken to imply it was produced, so honoring the import keeps it 已掌握.
  const produced = w.produced != null ? (w.produced ? 1 : 0) : (parseInt(w.mastery) >= 2 ? 1 : 0);
  // A fresh word (interval 0) is due now; a seeded word is due one interval out.
  const dueDate = w.due_date || (interval > 0 ? addDays(createdAt, interval) : createdAt);
  return [
    id,
    w.user_id,
    w.word,
    w.phonetic || null,
    w.pos || null,
    w.translation || null,
    w.meaning_en || null,
    normalizeExamples(w.examples),
    w.context || null,
    w.freq_rank ? parseInt(w.freq_rank) : null,
    masteryFor(interval, produced), // keep mastery consistent with schedule + production
    createdAt,
    dueDate,
    interval,
    w.ease != null ? Number(w.ease) : 2.5,
    reps,
    w.lapses != null ? parseInt(w.lapses) : 0,
    w.last_reviewed || null,
    produced,
    packNotes(w),
    normalizeTags(w.tags)
  ];
}
