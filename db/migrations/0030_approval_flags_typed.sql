-- Phase 3C, A2: typed flags on approval rows.
--
-- The reason a batch item was held back used to ride in the row's `reason`
-- text as a trailing marker (` [flag:target_not_in_research]`), read back
-- with a regex. That made free text the source of truth for a *decision*
-- rule. From here on the row carries a typed `flags` array:
--
--   [{"code": "target_not_in_research"}, {"code": "duplicate_target"}]
--   [{"code": "verifier_flagged"}]
--
-- The codes are closed (the shared schema owns them):
--
-- - `target_not_in_research` / `duplicate_target` — the deterministic
--   safeguards flagged the item. The user may still approve it item by item
--   (their override); "approve all" never includes it.
-- - `verifier_flagged` — the round's verifier flagged the item: shown for
--   review, never decidable, never executed.
--
-- The column is additive and idempotent. The backfill moves the rows that
-- were written under the old convention onto the typed field; rows that
-- carry no marker and were flagged become `verifier_flagged` (that is what
-- a flagged row without a marker meant). The server still reads the legacy
-- marker when a row has no typed flag, so a row written by an older server
-- keeps rendering its flag.
--
-- Apply with the other migrations (supabase db push | Supabase SQL editor).
--
-- ROLLBACK:
--   alter table approvals drop column if exists flags;

ALTER TABLE approvals
    ADD COLUMN IF NOT EXISTS flags jsonb NOT NULL DEFAULT '[]'::jsonb;

-- The rows that used the marker in their reason: the typed flag replaces it.
UPDATE approvals
SET flags = '[{"code": "target_not_in_research"}]'::jsonb
WHERE (flags IS NULL OR flags = '[]'::jsonb)
  AND reason LIKE '% [flag:target_not_in_research]%';

UPDATE approvals
SET flags = '[{"code": "duplicate_target"}]'::jsonb
WHERE (flags IS NULL OR flags = '[]'::jsonb)
  AND reason LIKE '% [flag:duplicate_target]%';

-- A flagged row without a marker was the verifier's verdict.
UPDATE approvals
SET flags = '[{"code": "verifier_flagged"}]'::jsonb
WHERE (flags IS NULL OR flags = '[]'::jsonb)
  AND flagged
  AND (reason IS NULL OR reason NOT LIKE '% [flag:%');

notify pgrst, 'reload schema';
