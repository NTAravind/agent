-- Phase 3B, step 4/6: verification flags on batch items.
--
-- The `verify` node judges the round's proposals before the lead raises the
-- batch. An item it flags (arguments that look injected, or an action
-- outside the goal) is shown to the user in its own list on the batch card —
-- never decidable — and the lead never executes it, whatever the batch
-- decides. Rows raised outside a batch keep the default false.
--
-- Apply with the other migrations (supabase db push | Supabase SQL editor).
--
-- ROLLBACK:
--   alter table approvals drop column if exists flagged;

ALTER TABLE approvals
    ADD COLUMN IF NOT EXISTS flagged boolean NOT NULL DEFAULT false;

notify pgrst, 'reload schema';
