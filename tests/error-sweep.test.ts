import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { describeApiError, describeTaskError, isSafeArabicMessage } from '../src/lib/api-errors.ts'

/**
 * A sweep over every server file, not only the ones this branch touched: the
 * point is that a *new* route cannot reintroduce a raw echo.
 */

const API_ROOT = new URL('../api', import.meta.url)

function serverFiles(dir = API_ROOT.pathname): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...serverFiles(full))
    else if (entry.endsWith('.ts')) out.push(full)
  }
  return out
}

/** Text that leaves the server: a response body, an error field or a stored row. */
const EGRESS = /(?:serverError|error|message|errorMessage)\s*:\s*[A-Za-z_$][\w$.]*\.message|serverError\([^)]*\.message/
const STORED = /\b(?:errorMessage|detail|cloneStatus|cloneDetail|reason)\s*[:=][^\n]*\.message\b/

/** The one redactor, or a builder that already refuses raw text. */
const SAFE = ['safeMessage(', 'redactSecrets(', 'redactValue(', 'scrubDiagnostic(', 'redactDiagnostic(', 'buildCancelFailure(']

/**
 * `provision.ts` is rewritten on `fix/p0-credential-transport`, where the same
 * rule is asserted by `tests/provision-credentials.test.ts`. It is listed here so
 * the sweep can run on every branch without being blind to it: the test below
 * proves this allow-list cannot hide a file the scanner no longer flags.
 */
const COVERED_ELSEWHERE = new Map<string, string>([
  ['/api/_lib/routes/projects-id-provision.ts', 'rewritten in #2, asserted by tests/provision-credentials.test.ts'],
])

function offenders(files: string[]): Array<{ file: string; line: number; text: string }> {
  const found: Array<{ file: string; line: number; text: string }> = []
  for (const file of files) {
    const lines = readFileSync(file, 'utf8').split('\n')
    lines.forEach((text, index) => {
      if (!EGRESS.test(text) && !STORED.test(text)) return
      if (SAFE.some((marker) => text.includes(marker))) return
      found.push({ file: file.replace(API_ROOT.pathname, '/api'), line: index + 1, text: text.trim() })
    })
  }
  return found
}

test('no server file hands a raw exception message to the client or the database', () => {
  const files = serverFiles()
  assert.ok(files.length > 15, 'the sweep actually walks the tree')
  const found = offenders(files)
  const unexpected = found.filter((hit) => !COVERED_ELSEWHERE.has(hit.file))
  assert.deepEqual(
    unexpected,
    [],
    `raw exception text reaches a response or a row:\n${unexpected.map((hit) => `${hit.file}:${hit.line} ${hit.text}`).join('\n')}`,
  )
})

test('an allow-listed file is either still deferred or actually redacted', () => {
  // Two legal states: the branch that rewrites the file has not merged yet (it
  // still matches the scanner), or it merged and the file now goes through the
  // redactor (it no longer matches). A third state — no longer matching and not
  // redacted — would mean the entry now hides a regression.
  const found = offenders(serverFiles())
  for (const [file, reason] of COVERED_ELSEWHERE) {
    const source = readFileSync(file.replace('/api/', `${API_ROOT.pathname}/`).replace('//', '/'), 'utf8')
    const redacted = /safeMessage\(|redactSecrets\(|redactValue\(/.test(source)
    const matches = found.some((hit) => hit.file === file)
    assert.ok(matches || redacted, `${file} (allow-listed: ${reason}) is neither deferred nor redacted`)
  }
})

test('the scanner is not vacuous: it flags the shapes that leaked', () => {
  const samples = [
    'return serverError(e.message)',
    'return serverError(e instanceof Error ? e.message : "boom")',
    'return json({ error: err.message }, { status: 500 })',
    'await markTerminalTask({ errorMessage: error.message })',
    "const cloneStatus = e instanceof Error ? e.message : 'clone failed'",
  ]
  for (const sample of samples) {
    assert.ok(EGRESS.test(sample) || STORED.test(sample), sample)
  }
  // And it accepts the redacted shape, which is the whole point.
  assert.equal(EGRESS.test('return serverError(safeMessage(e, "fallback"))'), false)
})

test('the launch failure is redacted before it is stored and returned', () => {
  const route = readFileSync(new URL('../api/_lib/routes/tasks.ts', import.meta.url), 'utf8')
  assert.match(route, /const message = safeMessage\(started\.error, 'تعذّر بدء الوكيل\.'\)/)
  assert.equal(route.includes('started.error instanceof Error ? started.error.message'), false)
})

test('a driver message cannot reach the retained server log either', () => {
  const tasks = readFileSync(new URL('../api/_lib/tasks.ts', import.meta.url), 'utf8')
  assert.match(tasks, /message: safeMessage\(e, ''\)\.slice\(0, 160\)/)
  assert.equal(tasks.includes('message: e instanceof Error ? e.message.slice(0, 160)'), false)
})

test('the client refuses technical text even if a server message slips through', () => {
  const unsafe = [
    'connect ECONNREFUSED 10.0.0.5:5432',
    'postgresql://user:secret@ep-x.neon.tech/db',
    'https://api.vercel.com/v2/sandboxes failed',
    'Error: something broke at handler (node_modules/x.js)',
    'sk-live-abc123 leaked',
  ]
  for (const text of unsafe) {
    assert.equal(isSafeArabicMessage(text), false, text)
    assert.doesNotMatch(describeTaskError(text), /ECONNREFUSED|neon\.tech|sk-live|node_modules|vercel\.com/i)
    assert.doesNotMatch(describeApiError({ status: 500, error: text }), /ECONNREFUSED|neon\.tech|sk-live|node_modules/i)
  }
  // A genuinely safe Arabic sentence is still shown as-is.
  assert.equal(isSafeArabicMessage('تعذّر بدء الوكيل.'), true)
  assert.equal(describeApiError({ status: 500, error: 'تعذّر بدء الوكيل.' }), 'تعذّر بدء الوكيل.')
})
