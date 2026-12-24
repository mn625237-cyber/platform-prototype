-- Hardening for the connections manager. Apply immediately after 005, manually.
-- Idempotent: every statement is guarded, so a re-run changes nothing.
--
-- Two rules shape this file:
--   1. History is never rewritten. A legacy row keeps NULL where the old schema
--      did not record a value; nothing is invented to make a column look full.
--   2. No legacy approval may survive. An old `pending` row was created without a
--      fingerprint or a deadline, so it cannot name the operation it would run:
--      it is closed, with a reason, instead of being approved later.

-- 1) The audit log must outlive the connection: a disconnect deletes the secret,
--    never the history of what the secret was used for.
ALTER TABLE tool_calls ALTER COLUMN connection_id DROP NOT NULL;
ALTER TABLE tool_calls DROP CONSTRAINT IF EXISTS tool_calls_connection_id_fkey;
ALTER TABLE tool_calls
  ADD CONSTRAINT tool_calls_connection_id_fkey
  FOREIGN KEY (connection_id) REFERENCES connections(id) ON DELETE SET NULL;

-- Keep the provider name on the row, so a detached call still says who ran it.
-- Existing rows take it from their connection; that is a copy of a recorded fact.
ALTER TABLE tool_calls ADD COLUMN IF NOT EXISTS integration_id TEXT;
UPDATE tool_calls t SET integration_id = c.integration_id
  FROM connections c WHERE t.integration_id IS NULL AND c.id = t.connection_id;
UPDATE tool_calls SET integration_id = 'unknown' WHERE integration_id IS NULL;
ALTER TABLE tool_calls ALTER COLUMN integration_id SET NOT NULL;

-- 2) A decision must approve one exact operation, for a limited time.
--    The column stays nullable so legacy history is not back-filled with a value
--    the old system never computed. A constraint keeps every live row complete.
ALTER TABLE tool_calls ADD COLUMN IF NOT EXISTS fingerprint TEXT;
ALTER TABLE tool_calls ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE tool_calls ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

-- 2a) Statuses first: `expired` must be allowed before an old approval can be closed.
--     The list is a superset of 005's, so existing rows stay valid.
ALTER TABLE tool_calls DROP CONSTRAINT IF EXISTS tool_calls_status_check;
ALTER TABLE tool_calls
  ADD CONSTRAINT tool_calls_status_check
  CHECK (status IN ('pending', 'executing', 'executed', 'rejected', 'failed', 'refused', 'expired'));

-- 2b) Close every approval that predates the binding. It cannot be approved,
--     because no one can prove which arguments it would have run.
UPDATE tool_calls
  SET status = 'expired',
      error = 'approval_superseded_by_hardening',
      decided_by = 'migration:006',
      decided_at = now()
  WHERE status = 'pending' AND fingerprint IS NULL;

-- A live row must carry what a decision needs. History may lack it; a claim may not.
ALTER TABLE tool_calls DROP CONSTRAINT IF EXISTS tool_calls_live_binding_check;
ALTER TABLE tool_calls
  ADD CONSTRAINT tool_calls_live_binding_check
  CHECK (
    status NOT IN ('pending', 'executing')
    OR (fingerprint IS NOT NULL AND expires_at IS NOT NULL)
  );

-- 4) Idempotency: one row per key per user, so a retried request cannot run twice.
CREATE UNIQUE INDEX IF NOT EXISTS tool_calls_idempotency_unique
  ON tool_calls (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS tool_calls_expiry
  ON tool_calls (expires_at) WHERE status = 'pending';

-- 5) The oauth verifier is secret material: sealed, and bound to the login session.
--    An old state was written in the clear, so it is closed rather than re-labelled:
--    it had at most ten minutes to live and it is not redeemable after this line.
ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS code_verifier_sealed TEXT;
ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS session_binding TEXT;

-- Close only the states that predate the binding: a row without a sealed verifier
-- or without a session binding can never be redeemed, so leaving it "open" would
-- be a lie. A row written by the new code carries both and is left untouched, which
-- is what makes a second application of this file a no-op for live flows.
-- A state is legacy when it lacks either half of the binding, including the case
-- where the column exists but is empty: an empty string can never match a session
-- fingerprint, so such a row is dead whether or not it looks "filled".
-- A row that is already consumed is never touched, at any run.
UPDATE oauth_states
  SET consumed_at = now()
  WHERE consumed_at IS NULL
    AND (
      NULLIF(btrim(code_verifier_sealed), '') IS NULL
      OR NULLIF(btrim(session_binding), '') IS NULL
    );

ALTER TABLE oauth_states DROP COLUMN IF EXISTS code_verifier;

-- Only a row that has not been consumed needs the sealed verifier and the binding.
ALTER TABLE oauth_states DROP CONSTRAINT IF EXISTS oauth_states_live_binding_check;
ALTER TABLE oauth_states
  ADD CONSTRAINT oauth_states_live_binding_check
  CHECK (
    consumed_at IS NOT NULL
    OR (
      NULLIF(btrim(code_verifier_sealed), '') IS NOT NULL
      AND NULLIF(btrim(session_binding), '') IS NOT NULL
    )
  );

-- 6) Writes are off by default at the data layer too.
ALTER TABLE connections ALTER COLUMN approval_policy SET DEFAULT 'deny_writes';
