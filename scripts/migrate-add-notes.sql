-- One-time migration: add the enrichment `notes` column (JSON: synonyms/root/mnemonic).
-- Already applied to the production `vocabmaster` D1.
-- Apply with: npx wrangler d1 execute vocabmaster --remote --file=scripts/migrate-add-notes.sql
ALTER TABLE vocab ADD COLUMN notes TEXT;
