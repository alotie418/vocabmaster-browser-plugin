-- Add `produced` to gate 已掌握 on verified production (spell/dict/pronounce),
-- not recognition alone. See lib/srs.js masteryFor(interval, produced).
-- Apply: npx wrangler d1 execute vocabmaster --remote --file=scripts/migrate-add-produced.sql
ALTER TABLE vocab ADD COLUMN produced INTEGER DEFAULT 0;

-- Backfill: existing words already flagged 已掌握 (mastery=2) predate this
-- rule; treat them as produced so they aren't silently downgraded. Words still
-- at mastery<2 stay unproduced and must earn it via a production review.
UPDATE vocab SET produced = 1 WHERE mastery >= 2;
