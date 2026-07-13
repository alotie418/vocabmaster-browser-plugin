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
