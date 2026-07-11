-- One-time migration: add spaced-repetition (SM-2) columns to an existing vocab table.
-- Already applied to the production `vocabmaster` D1 on the SRS rollout.
-- Apply with: npx wrangler d1 execute vocabmaster --remote --file=scripts/migrate-add-srs.sql
ALTER TABLE vocab ADD COLUMN due_date TEXT;
ALTER TABLE vocab ADD COLUMN "interval" INTEGER DEFAULT 0;
ALTER TABLE vocab ADD COLUMN ease REAL DEFAULT 2.5;
ALTER TABLE vocab ADD COLUMN reps INTEGER DEFAULT 0;
ALTER TABLE vocab ADD COLUMN lapses INTEGER DEFAULT 0;
ALTER TABLE vocab ADD COLUMN last_reviewed TEXT;
-- Existing words become due immediately so they enter the review queue.
UPDATE vocab SET due_date = created_at WHERE due_date IS NULL;
CREATE INDEX IF NOT EXISTS idx_vocab_due ON vocab(user_id, due_date);
