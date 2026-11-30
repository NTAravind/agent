-- Phase 3B, step 2: group the approvals one delegated round raises into a
-- single decision batch (ADR §7 amended — the lead raises one approval
-- batch, not one approval per child).
--
-- Every approval raised for a root task's proposals carries the same
-- `batch_id`. The mobile inbox shows the batch as one card, and the batch
-- decision endpoint (`POST /api/approvals/batch/:batchId`) decides its
-- items together. Rows raised outside a batch (ordinary chat, routines)
-- keep `batch_id` NULL and behave exactly as before.
--
-- Apply with the other migrations (supabase db push | Supabase SQL editor).
--
-- ROLLBACK:
--   drop index if exists idx_approvals_batch;
--   alter table approvals drop column if exists batch_id;

ALTER TABLE approvals
    ADD COLUMN IF NOT EXISTS batch_id uuid;

CREATE INDEX IF NOT EXISTS idx_approvals_batch
    ON approvals (batch_id);

notify pgrst, 'reload schema';
