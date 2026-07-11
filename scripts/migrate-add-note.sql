-- One-time migration: add a free-text personal `note` column (flat, singular).
-- Kept separate from the enrichment `notes` JSON column so the atomic packNotes
-- rewrite can never clobber it. Already applied to the production `vocabmaster` D1.
-- Apply with: npx wrangler d1 execute vocabmaster --remote --file=scripts/migrate-add-note.sql
ALTER TABLE vocab ADD COLUMN note TEXT;
