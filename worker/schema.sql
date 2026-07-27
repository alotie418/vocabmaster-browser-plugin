-- VocabMaster D1 schema (already applied to the production database `vocabmaster`).
-- For local dev: npx wrangler d1 execute vocabmaster --local --file=schema.sql
CREATE TABLE IF NOT EXISTS vocab (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  word TEXT NOT NULL,
  phonetic TEXT,
  pos TEXT,
  translation TEXT,
  meaning_en TEXT,
  examples TEXT,
  context TEXT,
  freq_rank INTEGER,
  mastery INTEGER DEFAULT 0,
  created_at TEXT NOT NULL,
  -- spaced-repetition scheduling (SM-2)
  due_date TEXT,                 -- ISO; a new word defaults to created_at (due now)
  "interval" INTEGER DEFAULT 0,  -- days until next review
  ease REAL DEFAULT 2.5,
  reps INTEGER DEFAULT 0,
  lapses INTEGER DEFAULT 0,
  last_reviewed TEXT,
  produced INTEGER DEFAULT 0,    -- 1 once correctly produced (spell/dict/pronounce); gates 已掌握
  notes TEXT,                    -- JSON: { synonyms:[], root, mnemonic } enrichment
  note TEXT,                     -- free-text personal note (flat, singular; never packed)
  tags TEXT                      -- delimiter-wrapped tag string, e.g. '|work|toefl|'
);
CREATE INDEX IF NOT EXISTS idx_vocab_user ON vocab(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_vocab_user_word ON vocab(user_id, word COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_vocab_due ON vocab(user_id, due_date);

-- Migration for a database created before the SRS columns existed (see scripts/migrate-add-srs.sql):
-- ALTER TABLE vocab ADD COLUMN due_date TEXT;
-- ALTER TABLE vocab ADD COLUMN "interval" INTEGER DEFAULT 0;
-- ALTER TABLE vocab ADD COLUMN ease REAL DEFAULT 2.5;
-- ALTER TABLE vocab ADD COLUMN reps INTEGER DEFAULT 0;
-- ALTER TABLE vocab ADD COLUMN lapses INTEGER DEFAULT 0;
-- ALTER TABLE vocab ADD COLUMN last_reviewed TEXT;
-- UPDATE vocab SET due_date = created_at WHERE due_date IS NULL;
-- CREATE INDEX IF NOT EXISTS idx_vocab_due ON vocab(user_id, due_date);

-- Grammar-point library (语法点库) — same SM-2 scheduling as vocab; wrong
-- answers live inside the exercises JSON pool (missed:true), no separate table.
-- Existing databases: apply scripts/migrate-add-grammar.sql instead.
CREATE TABLE IF NOT EXISTS grammar_points (
  id TEXT PRIMARY KEY,           -- crypto.randomUUID() in the Worker
  user_id TEXT NOT NULL,
  point TEXT NOT NULL,           -- 语法点名称（中文）
  topic TEXT,                    -- syllabus slug, see lib/grammar-topics.js
  explanation TEXT,
  examples TEXT,                 -- JSON [{en, zh}]
  exercises TEXT,                -- JSON exercise pool (≤12); wrong answers carry missed:true
  source TEXT,                   -- 'reading' | 'practice' | 'syllabus'
  created_at TEXT NOT NULL,
  due_date TEXT,                 -- ISO; a new point defaults to created_at (due now)
  "interval" INTEGER DEFAULT 0,
  ease REAL DEFAULT 2.5,
  reps INTEGER DEFAULT 0,
  lapses INTEGER DEFAULT 0,
  last_reviewed TEXT,
  produced INTEGER DEFAULT 0,    -- 1 once a compose exercise passed AI judging; gates 已掌握
  mastery INTEGER DEFAULT 0      -- masteryFor(interval, produced), same rule as vocab
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_grammar_user_point ON grammar_points(user_id, point COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_grammar_due ON grammar_points(user_id, due_date);

-- First-class sentence library. Content is stored once; each practice skill
-- has its own schedule so understanding/reconstruction and listening/dictation
-- can become strong at different rates.
CREATE TABLE IF NOT EXISTS sentences (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  text TEXT NOT NULL,
  translation TEXT,
  source TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sentences_user_text
  ON sentences(user_id, text COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS sentence_skills (
  sentence_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  skill TEXT NOT NULL,            -- 'reconstruct' | 'dictation'
  due_date TEXT NOT NULL,
  "interval" INTEGER DEFAULT 0,
  ease REAL DEFAULT 2.5,
  reps INTEGER DEFAULT 0,
  lapses INTEGER DEFAULT 0,
  last_reviewed TEXT,
  produced INTEGER DEFAULT 0,
  mastery INTEGER DEFAULT 0,
  PRIMARY KEY (sentence_id, skill),
  FOREIGN KEY (sentence_id) REFERENCES sentences(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sentence_skills_due
  ON sentence_skills(user_id, due_date);
