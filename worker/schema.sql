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
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vocab_user ON vocab(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_vocab_user_word ON vocab(user_id, word COLLATE NOCASE);
