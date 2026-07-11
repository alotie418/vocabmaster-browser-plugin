-- One-time migration: add a `tags` column for organizing words into decks.
-- Stored delimiter-wrapped (e.g. '|work|toefl|') so `tags LIKE '%|toefl|%'` matches
-- one tag cleanly. Already applied to the production `vocabmaster` D1.
-- Apply with: npx wrangler d1 execute vocabmaster --remote --file=scripts/migrate-add-tags.sql
ALTER TABLE vocab ADD COLUMN tags TEXT;
