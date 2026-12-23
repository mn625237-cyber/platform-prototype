-- Adds the `cancelling` state to the task lifecycle.
--
-- ORDER MATTERS: apply this BEFORE deploying code that writes `cancelling`.
-- A row in `cancelling` must stay inside uniq_tasks_active_project, otherwise the
-- project lock is released while the agent may still be running.
--
-- This repository has no migration runner: nothing in the app, the dev server or
-- the deploy config reads this directory, so the file owns its transaction
-- explicitly. PostgreSQL DDL is transactional, which means the dropped index and
-- its replacement are never visible separately: concurrent writers block on the
-- table lock until COMMIT, and a failure at any statement rolls every change back.
--
-- Run as ONE script, and do not add a wrapper transaction:
--      psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/003_cancelling_state.sql
-- Do NOT pass `--single-transaction`/`-1`: the file already begins a transaction,
-- and a nested BEGIN would make the COMMIT below close the outer one early.
--
BEGIN;

-- 0) Pre-flight, read only. Expected: 0.
--      SELECT count(*) FROM tasks WHERE status = 'cancelling';

-- 1) Widen the CHECK constraint on tasks.status.
--    The constraint is identified by column, never by "first CHECK on tasks": a
--    table may carry other CHECK constraints, and dropping one of those would be
--    silent data loss. If the constraint is missing, ambiguous, or does not
--    constrain exactly the known status set, this migration refuses to run.
DO $$
DECLARE
  status_attnum smallint;
  matched_names text[];
  matched_defs text[];
  chosen_name text;
  chosen_def text;
  literals text[];
  expected_old text[] := ARRAY['cancelled', 'completed', 'failed', 'queued', 'running'];
  expected_new text[] := ARRAY['cancelled', 'cancelling', 'completed', 'failed', 'queued', 'running'];
BEGIN
  SELECT attnum INTO status_attnum
  FROM pg_attribute
  WHERE attrelid = 'public.tasks'::regclass AND attname = 'status' AND NOT attisdropped;

  IF status_attnum IS NULL THEN
    RAISE EXCEPTION 'tasks.status column not found; refusing to migrate';
  END IF;

  SELECT array_agg(c.conname ORDER BY c.conname),
         array_agg(pg_get_constraintdef(c.oid) ORDER BY c.conname)
    INTO matched_names, matched_defs
  FROM pg_constraint c
  WHERE c.conrelid = 'public.tasks'::regclass
    AND c.contype = 'c'
    AND c.conkey = ARRAY[status_attnum];

  IF matched_names IS NULL OR array_length(matched_names, 1) = 0 THEN
    RAISE EXCEPTION 'no CHECK constraint on tasks(status) found; refusing to migrate';
  END IF;

  IF array_length(matched_names, 1) > 1 THEN
    RAISE EXCEPTION 'ambiguous CHECK constraints on tasks(status): %; refusing to migrate',
      array_to_string(matched_names, ', ');
  END IF;

  chosen_name := matched_names[1];
  chosen_def := matched_defs[1];

  SELECT array_agg(m[1] ORDER BY m[1]) INTO literals
  FROM regexp_matches(chosen_def, '''([a-z_]+)''', 'g') AS m;

  IF literals = expected_new THEN
    RAISE NOTICE 'tasks(status) CHECK already allows cancelling (%); leaving it untouched', chosen_name;
  ELSIF literals = expected_old THEN
    EXECUTE format('ALTER TABLE tasks DROP CONSTRAINT %I', chosen_name);
    EXECUTE format(
      'ALTER TABLE tasks ADD CONSTRAINT %I CHECK (status IN '
      '(''queued'', ''running'', ''cancelling'', ''completed'', ''failed'', ''cancelled''))',
      chosen_name
    );
  ELSE
    RAISE EXCEPTION 'CHECK constraint % on tasks(status) has an unexpected definition: %; refusing to migrate',
      chosen_name, chosen_def;
  END IF;
END $$;

-- 3) Rebuild the active-task guard with the three life-cycle statuses.
--    The table is small, so a transactional rebuild is cheaper and safer than
--    CONCURRENTLY (which cannot run inside a transaction block).
DROP INDEX IF EXISTS uniq_tasks_active_project;
CREATE UNIQUE INDEX uniq_tasks_active_project
  ON tasks (project_id)
  WHERE status IN ('queued', 'running', 'cancelling');

-- 4) Verify (still inside the transaction).
--    Expected index: UNIQUE ... (project_id) ... WHERE (status = ANY (ARRAY['queued','running','cancelling']))
--    Expected check: CHECK (... status = ANY (ARRAY['queued','running','cancelling','completed','failed','cancelled']))
SELECT pg_get_indexdef(to_regclass('public.uniq_tasks_active_project')) AS index_definition;
SELECT c.conname, pg_get_constraintdef(c.oid) AS status_constraint
FROM pg_constraint c
JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
WHERE c.conrelid = 'public.tasks'::regclass
  AND c.contype = 'c'
  AND a.attname = 'status';

COMMIT;
