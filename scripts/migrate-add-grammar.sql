-- Grammar-point library: persist grammar points (from 阅读 close-reading, 语法
-- practice, or the preset syllabus in lib/grammar-topics.js) with the same
-- SM-2 scheduling columns as vocab. Wrong answers live inside the exercises
-- JSON pool (missed:true), so there is no separate mistakes table.
-- Apply: npx wrangler d1 execute vocabmaster --remote --file=scripts/migrate-add-grammar.sql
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
