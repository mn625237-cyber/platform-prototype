import assert from 'node:assert/strict'
import { test } from 'node:test'
import { declaredRisks, findSpec, isDeclared, listSpecs, scopeLabels } from '../api/_lib/integrations/catalog.ts'

/**
 * The catalog is the only place a capability can be granted, so these invariants
 * are the real permission boundary: a route cannot ask for a scope that is not
 * declared here, and no integration can declare a capability it must not have.
 */

test('every integration declares an identity, a summary and an auth kind', () => {
  const specs = listSpecs()
  assert.ok(specs.length >= 3)
  for (const spec of specs) {
    assert.ok(spec.label.length > 0, `${spec.id} has no label`)
    assert.ok(spec.summary.length > 0, `${spec.id} has no summary`)
    assert.ok(['app_installation', 'oauth_mcp'].includes(spec.authKind), `${spec.id} auth kind`)
    assert.ok(spec.scopes.length > 0, `${spec.id} declares no scope`)
    for (const scope of spec.scopes) {
      assert.match(scope.id, /^[a-z_]+:(read|write)$|^[a-z-]+:(read|write)$/i, `${spec.id} scope id ${scope.id}`)
      assert.ok(scope.label.length > 0, `${spec.id} scope ${scope.id} has no label`)
    }
  }
})

test('Vercel may not declare a deploy, promote, secret or delete capability', () => {
  const vercel = findSpec('vercel')
  assert.ok(vercel)
  assert.deepEqual(declaredRisks(vercel), ['read'], 'Vercel is read-only by declaration')
  for (const scope of vercel.scopes) {
    assert.equal(scope.risk, 'read', `Vercel scope ${scope.id} must stay read-only`)
    assert.equal(/:write$/.test(scope.id), false, `Vercel scope ${scope.id} must not write`)
    assert.equal(/^(promote|env:|deployments:delete)/.test(scope.id), false, `Vercel must not grant ${scope.id}`)
  }
  assert.equal(scopeLabels(vercel).some((line) => line.includes('(write)')), false)
  for (const deny of ['deploy:production', 'promote', 'env:write', 'deployments:delete']) {
    assert.ok(vercel.forbidden.includes(deny), `Vercel must name ${deny} as forbidden`)
  }
})

test('Neon may not declare a write, migration or branch-delete capability', () => {
  const neon = findSpec('neon')
  assert.ok(neon)
  assert.deepEqual(declaredRisks(neon), ['read'])
  assert.deepEqual(
    neon.scopes.map((scope) => scope.id).sort(),
    ['diagnostics:read', 'schema:read'],
  )
  assert.ok(neon.forbidden.includes('sql:write'))
  assert.ok(neon.forbidden.includes('migrations:apply'))
})

test('GitHub declares where it writes, and marks the rest forbidden', () => {
  const github = findSpec('github')
  assert.ok(github)
  const risks = declaredRisks(github)
  assert.ok(risks.includes('write'), 'branch and pull request writes are declared')
  assert.equal(risks.includes('deploy'), false, 'no deploy capability through GitHub')
  assert.ok(github.forbidden.includes('repo:settings'))
  assert.ok(github.forbidden.includes('actions:secrets'))
})

test('availability is one of the three honest states, and matches the current phase', () => {
  const availability = Object.fromEntries(listSpecs().map((spec) => [spec.id, spec.availability]))
  assert.deepEqual(availability, {
    github: 'available',
    vercel: 'needs_consent',
    neon: 'not_implemented',
  })
})

test('a scope the catalog does not declare is refused', () => {
  const vercel = findSpec('vercel')
  const neon = findSpec('neon')
  assert.ok(vercel && neon)
  assert.equal(isDeclared(vercel, 'deployments:read'), true)
  assert.equal(isDeclared(vercel, 'deployments:write'), false)
  assert.equal(isDeclared(vercel, 'promote'), false)
  assert.equal(isDeclared(neon, 'sql:write'), false)
})

test('the catalog holds no credential value, only variable names', () => {
  const serialized = JSON.stringify(listSpecs())
  for (const spec of listSpecs()) {
    if (spec.credentialEnv) assert.match(spec.credentialEnv, /^[A-Z][A-Z0-9_]*$/, `${spec.id} credentialRef is a name`)
  }
  // A value would look like a token, not a variable name.
  assert.equal(/(sk-|ghp_|gho_|pat_|postgres:\/\/)/.test(serialized), false, 'no secret material in the catalog')
})

test('an unknown id resolves to null instead of a default', () => {
  assert.equal(findSpec('aws'), null)
  assert.equal(findSpec(''), null)
})
