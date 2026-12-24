-- Connections Manager schema. Apply manually; never from an agent.
-- Idempotent. Depends on 001 (users, projects) and 004 (integrations).

CREATE TABLE IF NOT EXISTS connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  integration_id TEXT NOT NULL,
  label TEXT,
  status TEXT NOT NULL DEFAULT 'disconnected'
    CHECK (status IN ('disconnected', 'needs_authorization', 'connected', 'expired', 'error')),
  auth_kind TEXT NOT NULL CHECK (auth_kind IN ('oauth', 'token')),
  granted_scopes TEXT[] NOT NULL DEFAULT '{}',
  approval_policy TEXT NOT NULL DEFAULT 'deny_writes'
    CHECK (approval_policy IN ('auto_read', 'always_ask', 'deny_writes')),
  account_label TEXT,
  last_error TEXT,
  last_probe_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One connection per provider per user per scope ('' = account wide).
CREATE UNIQUE INDEX IF NOT EXISTS connections_scope_unique
  ON connections (user_id, integration_id, COALESCE(project_id, ''));

CREATE INDEX IF NOT EXISTS connections_user ON connections (user_id, integration_id);
CREATE INDEX IF NOT EXISTS connections_project ON connections (project_id) WHERE project_id IS NOT NULL;

-- The credential lives here and nowhere else: an encrypted envelope with a key
-- version, so rotation is a re-encrypt and never a schema change.
CREATE TABLE IF NOT EXISTS connection_credentials (
  connection_id UUID PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  envelope TEXT NOT NULL,
  key_version SMALLINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per authorization attempt. `consumed_at` makes a code single use: a
-- replay finds no row to update, which is how state replay is refused.
CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  integration_id TEXT NOT NULL,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT,
  code_verifier TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS oauth_states_expiry ON oauth_states (expires_at);

-- Every ask, every decision, every execution: who asked, who approved, what ran.
CREATE TABLE IF NOT EXISTS tool_calls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT,
  tool TEXT NOT NULL,
  scope TEXT NOT NULL,
  risk TEXT NOT NULL CHECK (risk IN ('read', 'write', 'deploy', 'secret')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'executed', 'rejected', 'failed', 'refused')),
  actor TEXT NOT NULL,
  args JSONB,
  result JSONB,
  error TEXT,
  decided_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ,
  executed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS tool_calls_user_created ON tool_calls (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS tool_calls_pending ON tool_calls (connection_id) WHERE status = 'pending';
