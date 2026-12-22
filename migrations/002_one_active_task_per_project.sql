-- Guard: at most one active task (queued|running) per project.
-- This file only creates/verifies the index. It never changes task rows.
--
-- ORDER MATTERS: apply this migration BEFORE deploying the code that uses it.
-- Without the index the application refuses to create tasks (503) instead of
-- running them without protection.
--
-- 0) Pre-flight, read only. If it returns rows, the project has more than one
--    active task. Do NOT cancel those rows with SQL: a row that is cancelled
--    while its agent still runs frees the project for a second concurrent agent.
--    Stop the agent first (POST /api/tasks/{id}/cancel, which verifies the stop),
--    then re-run this pre-flight:
--      SELECT project_id, count(*) AS active
--      FROM tasks
--      WHERE status IN ('queued','running')
--      GROUP BY project_id HAVING count(*) > 1;
--
-- 1) Create the index only if it does not exist. If an index with this exact
--    name already exists with a different definition, fail loudly instead of
--    silently keeping a weaker guard.
DO $$
DECLARE
  existing text;
BEGIN
  SELECT pg_get_indexdef(to_regclass('public.uniq_tasks_active_project')) INTO existing;
  IF existing IS NULL THEN
    CREATE UNIQUE INDEX uniq_tasks_active_project
      ON tasks (project_id)
      WHERE status IN ('queued', 'running');
  ELSIF existing NOT LIKE '%UNIQUE%'
     OR existing NOT LIKE '%(project_id)%'
     OR existing NOT LIKE '%queued%'
     OR existing NOT LIKE '%running%' THEN
    RAISE EXCEPTION 'uniq_tasks_active_project exists with an unexpected definition: %', existing;
  END IF;
END $$;
--
-- 2) Verify. Expected output contains: UNIQUE ... (project_id) ... WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]))
SELECT pg_get_indexdef(to_regclass('public.uniq_tasks_active_project')) AS index_definition;
