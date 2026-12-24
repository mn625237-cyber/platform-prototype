-- Integrations registry: one row per provider, one row per requested action.
-- Declared scopes live in code (api/_lib/integrations/catalog.ts); this schema
-- stores state and the audit trail only. Apply manually; never from an agent.
-- Idempotent.

CREATE TABLE IF NOT EXISTS integrations (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'disconnected'
    CHECK (status IN ('disconnected', 'pending_approval', 'connected', 'failed')),
  consent TEXT NOT NULL DEFAULT 'none'
    CHECK (consent IN ('none', 'pending', 'granted')),
  -- The name of the variable holding the credential. The value is never stored.
  credential_ref TEXT,
  last_probe_at TIMESTAMPTZ,
  last_probe_ok BOOLEAN,
  last_detail TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS integration_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  integration_id TEXT NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  risk TEXT NOT NULL CHECK (risk IN ('read', 'write', 'deploy', 'secret')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'executed', 'failed')),
  -- 'agent' when a conversation asked, 'user' when the screen did.
  actor TEXT NOT NULL,
  requested_by UUID REFERENCES users(id) ON DELETE SET NULL,
  decided_by TEXT,
  payload JSONB,
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ,
  executed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS integration_actions_integration_created
  ON integration_actions (integration_id, created_at DESC);

CREATE INDEX IF NOT EXISTS integration_actions_status_created
  ON integration_actions (status, created_at DESC);

COMMENT ON COLUMN integrations.credential_ref IS
  'environment variable name only; a value here would be a leak';

INSERT INTO integrations (id, provider) VALUES
  ('github', 'github'),
  ('vercel', 'vercel'),
  ('neon', 'neon')
ON CONFLICT (id) DO NOTHING;
