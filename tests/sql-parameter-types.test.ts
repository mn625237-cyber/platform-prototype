import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { buildCancelFailure, signalMayHaveBeenSent } from '../api/_lib/cancel-failure.ts'

const API = new URL('../api/', import.meta.url)

function apiSources(dir: URL): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const child = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir)
    if (entry.isDirectory()) out.push(...apiSources(child))
    else if (entry.name.endsWith('.ts')) out.push({ path: entry.name, text: readFileSync(child, 'utf8') })
  }
  return out
}

/** Balanced region of `jsonb_build_object(` … `)` as raw source text. */
function jsonbCalls(text: string): string[] {
  const calls: string[] = []
  let from = 0
  for (;;) {
    const start = text.indexOf('jsonb_build_object(', from)
    if (start < 0) return calls
    let depth = 0
    let end = start + 'jsonb_build_object'.length
    for (; end < text.length; end += 1) {
      if (text[end] === '(') depth += 1
      else if (text[end] === ')') {
        depth -= 1
        if (depth === 0) break
      }
    }
    calls.push(text.slice(start, end + 1))
    from = end + 1
  }
}

/**
 * A placeholder inside `jsonb_build_object` has no type context: the function
 * takes `"any"`, so PostgreSQL cannot infer the type of `$n` and answers
 * 42P18. That is how the production cancel broke. Every placeholder there must
 * carry an explicit cast.
 */
test('every JSONB parameter carries an explicit type cast', () => {
  const bare: string[] = []
  let placeholders = 0
  for (const source of apiSources(API)) {
    for (const call of jsonbCalls(source.text)) {
      for (const match of call.matchAll(/\$\{[^}]*\}/g)) {
        placeholders += 1
        const after = call.slice((match.index ?? 0) + match[0].length)
        if (!/^\s*::\s*[a-z]/i.test(after)) bare.push(`${source.path}: ${match[0]}`)
      }
    }
  }
  assert.ok(placeholders > 0, 'the analyzer must see the JSONB parameters it guards')
  assert.deepEqual(bare, [], 'a bare JSONB placeholder fails at runtime with 42P18')
})

test('the analyzer flags the exact shape that broke production', () => {
  // The pre-fix statement: a bare placeholder inside jsonb_build_object.
  const broken = "jsonb_build_object('stopAttemptToken', ${token}, 'cancelExhausted', false)"
  const bare = jsonbCalls(broken).flatMap((call) =>
    [...call.matchAll(/\$\{[^}]*\}/g)].filter(
      (match) => !/^\s*::\s*[a-z]/i.test(call.slice((match.index ?? 0) + match[0].length)),
    ),
  )
  assert.equal(bare.length, 1, 'the guard must see the production bug, not pass vacuously')
  const fixed = "jsonb_build_object('stopAttemptToken', ${token}::text, 'cancelExhausted', false::boolean)"
  const clean = jsonbCalls(fixed).flatMap((call) =>
    [...call.matchAll(/\$\{[^}]*\}/g)].filter(
      (match) => !/^\s*::\s*[a-z]/i.test(call.slice((match.index ?? 0) + match[0].length)),
    ),
  )
  assert.deepEqual(clean, [])
})

test('the stop claim and the stop outcome are the two JSONB writes, both cast', () => {
  const tasks = readFileSync(new URL('../api/_lib/tasks.ts', import.meta.url), 'utf8')
  assert.match(tasks, /'stopAttemptToken', \$\{token\}::text/)
  assert.match(tasks, /'stopAttemptOutcome', NULL::text/)
  assert.match(tasks, /'cancelExhausted', false::boolean/)
  assert.match(tasks, /'stopAttemptOutcome', \$\{params\.outcome\}::text/)
  assert.match(tasks, /AND checkpoint->>'stopAttemptToken' = \$\{params\.token\}::text/)
  // A parameter compared to an integer must say so, not lean on inference.
  const comparisons = tasks.match(/< \$\{params\.maxAttempts\}(?!::)/g) ?? []
  assert.deepEqual(comparisons, [], 'every attempt-budget comparison is cast to int')
})

test('42P18 is reported as an infrastructure fault, never as a bad request', () => {
  const error = Object.assign(new Error('could not determine data type of parameter $1'), {
    name: 'NeonDbError',
    code: '42P18',
  })
  const failure = buildCancelFailure({ stage: 'claim', error })
  assert.equal(failure.status, 503)
  assert.equal(failure.log.code, '42P18')
  assert.equal(failure.log.kind, 'transport')
  assert.equal(failure.body.signalMayHaveBeenSent, false)
  assert.match(failure.body.error, /لم تُرسل أي إشارة إيقاف/)
  assert.doesNotMatch(JSON.stringify(failure.body), /parameter|NeonDbError|42P18/)
})

test('a claim that throws cannot be reported as a success or a signal', () => {
  const cancelRoute = readFileSync(new URL('../api/_lib/routes/tasks-id-cancel.ts', import.meta.url), 'utf8')
  const claimCatch = cancelRoute.slice(
    cancelRoute.indexOf('claim = await claimStopAttempt'),
    cancelRoute.indexOf('if (!claim.ok)'),
  )
  // Only a CHECK violation is translated; everything else must propagate.
  assert.match(claimCatch, /isCheckViolation\(error\)/)
  assert.match(claimCatch, /throw error/)
  assert.doesNotMatch(claimCatch, /status: 200|ok: true/)
  // The claim precedes the stop sequence, so a claim failure cannot have signalled.
  const claimIndex = cancelRoute.indexOf('claim = await claimStopAttempt')
  const stopIndex = cancelRoute.indexOf('await attemptStop(task.checkpoint)')
  assert.ok(claimIndex > 0 && stopIndex > claimIndex, 'the claim runs before any signal')
  assert.equal(signalMayHaveBeenSent('claim'), false)
})

test('a claim only succeeds after the database returned a row', () => {
  const tasks = readFileSync(new URL('../api/_lib/tasks.ts', import.meta.url), 'utf8')
  const claim = tasks.slice(tasks.indexOf('export async function claimStopAttempt'))
  const body = claim.slice(0, claim.indexOf('return { ok: true, epoch: Number(row.epoch), token: row.token }'))
  assert.match(body, /if \(!row\) \{/)
  assert.match(body, /RETURNING \(checkpoint->>'stopEpoch'\) AS epoch/)
  assert.equal(body.includes('catch'), false, 'a driver error must not be turned into a refused claim')
})
