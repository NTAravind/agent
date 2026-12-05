-- Phase 4, step 3: the extended skill frontmatter.
--
-- A `SKILL.md` file may now carry four optional frontmatter fields besides
-- `name`, `description` and `tools`:
--
--   version         — the skill's own revision ("1.0.0")
--   optional_tools  — tools the skill can make do with when they are
--                     available; like `tools` they may only NARROW, and a
--                     skill never grants a tool the agent does not have
--   input_schema    — what the skill expects as input (descriptive)
--   output_format   — what the skill produces (descriptive)
--
-- The vault file is the source of truth and the `skills` table is its
-- rebuilt index, so the four fields need their own columns — otherwise a
-- vault sync would drop them and the index would no longer describe the
-- file it came from.
--
-- Every column is nullable and every one of them is written by the server
-- only: an old skill row simply has NULLs, which is exactly how the parser
-- treats a file without the fields. No backfill: the next vault sync fills
-- the rows it owns.
--
-- Apply with the other migrations (supabase db push | Supabase SQL editor).
--
-- ROLLBACK:
--   alter table skills drop column if exists version;
--   alter table skills drop column if exists optional_tools;
--   alter table skills drop column if exists input_schema;
--   alter table skills drop column if exists output_format;

ALTER TABLE skills
    ADD COLUMN IF NOT EXISTS version text,
    ADD COLUMN IF NOT EXISTS optional_tools text[] DEFAULT '{}'::text[],
    ADD COLUMN IF NOT EXISTS input_schema text,
    ADD COLUMN IF NOT EXISTS output_format text;

notify pgrst, 'reload schema';
