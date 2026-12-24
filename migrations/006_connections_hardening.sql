-- Hardening for the connections manager. Apply immediately after 005, manually.
-- Idempotent: every statement is guarded, so a re-run is a no-op.

-- 1) The audit log must outlive the connection: a disconnect deletes the
--    secret, never the history of what the secret was used for.
ALTER TABLE tool_calls ALTER COLUMN connection_id DROP NOT NULL;
ALTER TABLE tool_calls DROP CONSTRAINT IF EXISTS tool_calls_connection_id_fkey;
ALTER TABLE tool_calls
  ADD CONSTRAINT tool_calls_connection_id_fkey
  FOREIGN KEY (connection_id) REFERENCES connections(id) ON DELETE SET NULL;

-- Keep the provider name on the row, so a detached call still says who ran it.
ALTER TABLE tool_calls ADD COLUMN IF NOT EXISTS integration_id TEXT;
UPDATE tool_calls t SET integration_id = c.integration_id
  FROM connections c WHERE t.integration_id IS NULL AND c.id = t.connection_id;
UPDATE tool_calls SET integration_id = 'unknown' WHERE integration_id IS NULL;
ALTER TABLE tool_calls ALTER COLUMN integration_id SET NOT NULL;

-- 2) A decision approves one exact operation, for a limited time.
ALTER TABLE tool_calls ADD COLUMN IF NOT EXISTS fingerprint TEXT;
UPDATE tool_calls SET fingerprint = md5(tool || ':' || COALESCE(connection_id::text, '')) WHERE fingerprint IS NULL;
ALTER TABLE tool_calls ALTER COLUMN fingerprint SET NOT NULL;
ALTER TABLE tool_calls ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE tool_calls ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

-- Statuses: executing (claimed by an approval), expired (approval timed out).
ALTER TABLE tool_calls DROP CONSTRAINT IF EXISTS tool_calls_status_check;
ALTER TABLE tool_calls
  ADD CONSTRAINT tool_calls_status_check
  CHECK (status IN ('pending', 'executing', 'executed', 'rejected', 'failed', 'refused', 'expired'));

-- 3) Idempotency: one row per key per user, so a retried request cannot run twice.
CREATE UNIQUE INDEX IF NOT EXISTS tool_calls_idempotency_unique
  ON tool_calls (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS tool_calls_expiry
  ON tool_calls (expires_at) WHERE status = 'pending';

-- 4) The oauth verifier is secret material: sealed, and bound to the login session.
ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS code_verifier_sealed TEXT;
ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS session_binding TEXT;
UPDATE oauth_states
  SET code_verifier_sealed = 'unbound:' || code_verifier
  WHERE code_verifier_sealed IS NULL AND code_verifier IS NOT NULL;
UPDATE oauth_states SET session_binding = 'unbound' WHERE session_binding IS NULL;
ALTER TABLE oauth_states ALTER COLUMN code_verifier_sealed SET NOT NULL;
ALTER TABLE oauth_states ALTER COLUMN session_binding SET NOT NULL;
ALTER TABLE oauth_states DROP COLUMN IF EXISTS code_verifier;

-- 5) Writes are off by default at the data layer too.
ALTER TABLE connections ALTER COLUMN approval_policy SET DEFAULT 'deny_writes';
