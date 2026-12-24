import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const createRoute = readFileSync('api/_lib/routes/tasks.ts', 'utf8')
const pollRoute = readFileSync('api/_lib/routes/tasks-id.ts', 'utf8')

test('the create route takes a baseline for read tasks too', () => {
  assert.doesNotMatch(
    createRoute,
    /if \(mode === 'write'\) \{\s*try \{\s*const snapshot/,
    'the baseline snapshot must not be write-only',
  )
  assert.match(createRoute, /let baselineTree: string \| null = null\s*try \{/)
  assert.match(
    createRoute,
    /if \(mode === 'read' && !isTreeHash\(baselineTree\)\)/,
    'a read task without a baseline must not run',
  )
})

test('a read task without a baseline is finished before any exec', () => {
  const guardAt = createRoute.indexOf("if (mode === 'read' && !isTreeHash(baselineTree))")
  const argsAt = createRoute.indexOf('const args = buildOpencodeArgs')
  assert.ok(guardAt > 0 && argsAt > 0)
  assert.ok(guardAt < argsAt, 'the baseline check must run before the agent command is built')
  const block = createRoute.slice(guardAt, argsAt)
  assert.match(block, /target: 'failed'/)
  assert.match(block, /proof: \{ kind: 'never_launched' \}/)
})

test('the poll route decides read verification instead of ignoring failures', () => {
  assert.match(pollRoute, /decideReadVerification\(\{/)
  assert.match(pollRoute, /READ_UNVERIFIED_MESSAGE\[readVerdict\.reason\]/)
  assert.doesNotMatch(
    pollRoute,
    /catch \{\s*\/\/ No proof of a violation/,
    'a failed snapshot or diff must never be swallowed',
  )
})

test('an unverified read task is never reported as completed', () => {
  const start = pollRoute.indexOf("if (readVerdict?.kind === 'unverified')")
  assert.ok(start > 0, 'the unverified branch must exist')
  const end = pollRoute.indexOf('if (readViolations.length > 0)', start)
  assert.ok(end > start, 'the unverified branch must end before the violation branch')
  const block = pollRoute.slice(start, end)
  assert.match(block, /target: 'failed'/)
  assert.match(block, /commandExitProofFrom\(cmdStatus, checkpoint\)/)
  assert.doesNotMatch(block, /target: 'completed'/)
})

test('a failure after a launch never writes never_launched', () => {
  assert.match(createRoute, /let launchedCommandId: string \| null = null/)
  assert.match(createRoute, /launchedCommandId = commandId/)
  const catchBlock = createRoute.slice(createRoute.indexOf('} catch (e) {\n      const raw'))
  const guard = catchBlock.indexOf('if (launchedCommandId === null && !launchRecorded)')
  const neverLaunched = catchBlock.indexOf("proof: { kind: 'never_launched' }")
  assert.ok(guard > 0, 'the failure path must branch on whether exec started')
  assert.ok(neverLaunched > guard, 'never_launched must be used only before a launch')
  assert.match(
    catchBlock,
    /expectedStatuses: \['queued', 'running'\]/,
    'a launched-but-unprovable task stays active',
  )
  assert.match(catchBlock, /launchedCommandId === null \? \(launchRecorded \? 'unknown' : 'failed'\) : 'running'/)
})

test('the failure response never claims failed once the agent may be alive', () => {
  assert.match(
    createRoute,
    /const finalStatus = launchedCommandId === null \? \(launchRecorded \? 'unknown' : 'failed'\) : 'running'/,
    'a launch whose id was lost may not be reported as failed',
  )
})
