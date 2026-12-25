import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { test } from 'node:test'
import { ROUTES, handleApiRequest, matchRoute, segmentsOf } from '../api/[...path].ts'

const operation = (pattern: string, method: string) => {
  const segments = pattern.split('/').map((part) => (part.startsWith(':') ? 'sample-id' : part))
  return matchRoute(ROUTES, method, segments)
}

test('the router mounts every route the application had before consolidation', () => {
  assert.deepEqual(
    ROUTES.map((entry) => entry.pattern).sort(),
    [
      'auth/callback',
      'auth/login',
      'auth/logout',
      'auth/me',
      'connections',
      'connections/:id',
      'connections/:id/test',
      'integrations',
      'integrations/:id/actions',
      'integrations/:id/verify',
      'integrations/actions/:actionId/decide',
      'integrations/audit',
      'oauth/:provider/callback',
      'oauth/:provider/start',
      'projects',
      'projects/:id/messages',
      'projects/:id/provision',
      'tasks',
      'tasks/:id',
      'tasks/:id/cancel',
      'tasks/:id/publish',
      'tools',
      'tools/calls',
      'tools/calls/:id/decide',
      'tools/run',
    ],
  )
})

test('each route resolves for the methods its module exports, and refuses the rest', () => {
  const declared: Array<[string, string[]]> = [
    ['auth/callback', ['GET']],
    ['auth/login', ['GET']],
    ['auth/logout', ['POST']],
    ['auth/me', ['GET']],
    ['connections', ['GET', 'POST']],
    ['connections/:id', ['GET', 'PATCH', 'DELETE']],
    ['connections/:id/test', ['POST']],
    ['integrations', ['GET']],
    ['integrations/audit', ['GET']],
    ['integrations/:id/actions', ['GET', 'POST']],
    ['integrations/:id/verify', ['POST']],
    ['integrations/actions/:actionId/decide', ['POST']],
    ['oauth/:provider/callback', ['GET']],
    ['oauth/:provider/start', ['POST']],
    ['projects', ['GET']],
    ['projects/:id/messages', ['GET']],
    ['projects/:id/provision', ['POST']],
    ['tasks', ['POST']],
    ['tasks/:id', ['GET']],
    ['tasks/:id/cancel', ['POST']],
    ['tasks/:id/publish', ['POST']],
    ['tools', ['GET']],
    ['tools/run', ['POST']],
    ['tools/calls', ['GET']],
    ['tools/calls/:id/decide', ['POST']],
  ]
  for (const [pattern, methods] of declared) {
    for (const method of methods) {
      const match = operation(pattern, method)
      assert.equal(match.kind, 'handler', `${method} ${pattern} must reach a handler`)
    }
    const refused = operation(pattern, 'BREW')
    assert.equal(refused.kind, 'method_not_allowed', `${pattern} must refuse an unsupported method`)
  }
})

test('an unknown path is a 404, and a known path with the wrong method is a 405', async () => {
  const unknown = await handleApiRequest(new Request('https://app.test/api/does-not-exist', { method: 'GET' }))
  assert.equal(unknown.status, 404)
  assert.deepEqual(await unknown.json(), { error: 'not_found' })

  const wrongMethod = await handleApiRequest(new Request('https://app.test/api/tools/run', { method: 'GET' }))
  assert.equal(wrongMethod.status, 405)
  assert.deepEqual(await wrongMethod.json(), { error: 'method_not_allowed' })
})

test('the path after /api is what the table sees, however the deployment mounts it', () => {
  assert.deepEqual(segmentsOf('https://app.test/api/connections/abc?x=1'), ['connections', 'abc'])
  assert.deepEqual(segmentsOf('https://app.test/connections/abc'), ['connections', 'abc'])
  assert.deepEqual(segmentsOf('https://app.test/api/oauth/vercel/callback'), ['oauth', 'vercel', 'callback'])
  assert.deepEqual(segmentsOf('https://app.test/api'), [])
})

/**
 * Vercel turns every deployable file under `api/` into a function, at any depth, and
 * ignores paths whose segment starts with `_`. The count below follows those rules;
 * it is a local count of deployable files, not Vercel's build output.
 */
function deployableFunctions(dir: string, prefix = ''): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('_') || entry.name === 'node_modules') continue
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      found.push(...deployableFunctions(`${dir}/${entry.name}`, relative))
      continue
    }
    if (!/\.(ts|js|mjs|cjs)$/.test(entry.name)) continue
    if (entry.name.endsWith('.d.ts')) continue
    found.push(relative)
  }
  return found.sort()
}

test('by Vercel routing rules the api directory holds one function, and never more than twelve', () => {
  const functions = deployableFunctions(new URL('../api', import.meta.url).pathname)
  assert.deepEqual(functions, ['[...path].ts'], 'every route is mounted from the one catch-all file')
  assert.ok(functions.length <= 12, `api/ holds ${functions.length} deployable files; the plan allows twelve`)
})

test('no handler is left behind as its own function, and the moved modules stay unreachable', () => {
  const functions = deployableFunctions(new URL('../api', import.meta.url).pathname)
  for (const legacy of ['auth/login', 'connections/index', 'tasks/[id]/cancel', 'tools/run']) {
    assert.equal(functions.includes(`${legacy}.ts`), false, `${legacy}.ts must not be a function any more`)
  }
  const modules = readdirSync(new URL('../api/_lib/routes', import.meta.url))
  assert.equal(modules.length, 25, 'the 25 route modules are all under the ignored _lib path')
})
