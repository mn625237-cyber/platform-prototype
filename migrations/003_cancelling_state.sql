-- Adds the `cancelling` state to the task lifecycle.
--
-- ORDER MATTERS: apply this BEFORE deploying code that writes `cancelling`.
-- A row in `cancelling` must stay inside uniq_tasks_active_project, otherwise
-- the project lock is released while the agent may still be running.
--
-- Everything below is one transaction: PostgreSQL DDL is transactional, so no
-- session ever observes the status CHECK without an index that covers it. If any
-- statement fails the whole migration rolls back and the old behaviour stays
-- intact. This file never reads or writes task rows.
--
-- 0) Pre-flight, read only. Expected: 0.
--      SELECT count(*) FROM tasks WHERE status = 'cancelling';
--
-- 1) Widen the status CHECK (the constraint name is the PostgreSQL default).
DO $$
DECLARE
  constraint_name text;
BEGIN
  SELECT c.conname INTO constraint_name
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  WHERE t.relname = 'tasks' AND c.contype = 'c'
  LIMIT 1;

  IF constraint_name IS NULL THEN
    RAISE EXCEPTION 'tasks has no status CHECK constraint to widen';
  END IF;

  EXECUTE format('ALTER TABLE tasks DROP CONSTRAINT %I', constraint_name);
  ALTER TABLE tasks ADD CONSTRAINT tasks_status_check
    CHECK (status IN ('queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled'));
END $$;

-- 2) Rebuild the active-task guard with the three life-cycle statuses.
--    Table is small, so a transactional rebuild is cheaper and safer than
--    CONCURRENTLY (which cannot run inside a transaction block).
DROP INDEX IF EXISTS uniq_tasks_active_project;
CREATE UNIQUE INDEX uniq_tasks_active_project
  ON tasks (project_id)
  WHERE status IN ('queued', 'running', 'cancelling');

-- 3) Verify. Expected: UNIQUE ... (project_id) ... WHERE (status = ANY (ARRAY['queued','running','cancelling']))
SELECT pg_get_indexdef(to_regclass('public.uniq_tasks_active_project')) AS index_definition;
SELECT pg_get_constraintdef(oid) AS status_constraint
FROM pg_constraint
WHERE conrelid = 'tasks'::regclass AND contype = 'c';
