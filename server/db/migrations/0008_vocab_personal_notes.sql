-- target-schema: core
-- Personal mnemonic notes for vocabulary words, synced across full-screen study and in-paper lookups.

ALTER TABLE vocab_word_progress
  ADD COLUMN IF NOT EXISTS personal_note TEXT NOT NULL DEFAULT '';
