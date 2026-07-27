-- Add first-class sentence learning with independent reconstruction/dictation schedules.
-- Apply to an existing D1 database before deploying the matching Worker.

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
  skill TEXT NOT NULL,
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
