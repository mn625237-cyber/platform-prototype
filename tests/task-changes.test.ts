import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildSnapshotScript,
  buildTreeDiffScript,
  isTreeHash,
  parseSnapshotTree,
  quoteShell,
  summarizeChanges,
} from '../api/_lib/changes.ts'
import { buildOpencodeArgs, buildReadPrompt, buildWritePrompt, normalizeTaskMode } from '../api/_lib/opencode.ts'
import {
  asTaskChanges,
  changeHeadline,
  changeStatusLabel,
  changeTotals,
  type TaskChanges,
} from '../src/lib/changes.ts'

const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)

test('normalizeTaskMode defaults to read and accepts only write', () => {
  assert.equal(normalizeTaskMode(undefined), 'read')
  assert.equal(normalizeTaskMode(null), 'read')
  assert.equal(normalizeTaskMode('read'), 'read')
  assert.equal(normalizeTaskMode('deploy'), 'read')
  assert.equal(normalizeTaskMode(42), 'read')
  assert.equal(normalizeTaskMode('write'), 'write')
  assert.equal(normalizeTaskMode(' WRITE '), 'write')
})

test('read mode uses the readonly agent and starts fresh, write mode keeps session and --auto', () => {
  const session = 'ses_abc123def456ghi789'
  const read = buildOpencodeArgs({ prompt: 'p', sessionId: session, mode: 'read' })
  assert.deepEqual(read, ['run', '--agent', 'readonly', '--format', 'json', 'p'])
  // A blanket auto-approval would also approve shell, so read mode must not have it.
  assert.equal(read.includes('--auto'), false)
  assert.equal(read.includes('--session'), false, 'read tasks never continue an earlier session')
  assert.equal(read.includes('--standalone'), false, 'OpenCode 1.19.6 has no --standalone')
  const write = buildOpencodeArgs({ prompt: 'p', sessionId: session, mode: 'write' })
  assert.deepEqual(write, ['run', '--session', session, '--auto', '--format', 'json', 'p'])
  assert.equal(write.includes('readonly'), false)
  assert.equal(write.includes('--standalone'), false)
  assert.equal(write.includes('--agent'), false)
  assert.deepEqual(buildOpencodeArgs({ prompt: 'p', mode: 'write' }), ['run', '--auto', '--format', 'json', 'p'])
  assert.deepEqual(buildOpencodeArgs({ prompt: 'p', mode: 'write', model: 'anthropic/claude-sonnet-4-6' }), [
    'run', '--auto', '--model', 'anthropic/claude-sonnet-4-6', '--format', 'json', 'p',
  ])
})

test('write prompt keeps the user request and forbids pushing to the remote', () => {
  const prompt = buildWritePrompt('أضف زرًا للنسخ')
  assert.ok(prompt.includes('أضف زرًا للنسخ'))
  assert.ok(prompt.includes('git push'))
  assert.ok(prompt.includes('git commit'))
  assert.ok(prompt.includes('.env'))
})

test('read prompt still forbids any modification', () => {
  const prompt = buildReadPrompt('اشرح البنية')
  assert.ok(prompt.includes('اشرح البنية'))
  assert.ok(prompt.includes('لا تعدّل أي ملف'))
})

test('snapshot script uses a throwaway index so the real index is untouched', () => {
  const script = buildSnapshotScript('/workspaces/repo', '/tmp/pb-base-x.index')
  assert.ok(script.includes("export GIT_INDEX_FILE='/tmp/pb-base-x.index'"))
  assert.ok(script.includes("cd '/workspaces/repo'"))
  assert.ok(script.includes('git write-tree'))
  assert.ok(script.includes('rm -f "$GIT_INDEX_FILE"'))
})

test('diff script compares the two tree snapshots, not HEAD or the worktree', () => {
  const script = buildTreeDiffScript({ directory: '/workspaces/repo', baseTree: BASE, headTree: HEAD, format: 'numstat' })
  assert.ok(script.includes('--numstat'))
  assert.ok(script.includes(`${BASE} ${HEAD}`))
  assert.ok(script.includes('--find-renames'))
  assert.equal(script.includes('HEAD'), false)
  assert.equal(script.includes('--cached'), false)
})

test('diff script rejects anything that is not a real tree hash', () => {
  for (const bad of ['HEAD', '', 'not-a-hash', `${BASE}; rm -rf /`, '../etc', 'A'.repeat(40)]) {
    assert.equal(isTreeHash(bad), false, bad)
    assert.throws(() => buildTreeDiffScript({ directory: '/d', baseTree: bad, headTree: HEAD, format: 'name-status' }))
    assert.throws(() => buildTreeDiffScript({ directory: '/d', baseTree: BASE, headTree: bad, format: 'name-status' }))
  }
  assert.equal(isTreeHash(BASE), true)
  assert.equal(isTreeHash('f'.repeat(64)), true)
})

test('snapshot output parsing only trusts the last valid tree hash', () => {
  assert.equal(parseSnapshotTree(`${BASE}\n`), BASE)
  assert.equal(parseSnapshotTree(`fatal: not a git repository\n${HEAD}\n`), HEAD)
  assert.equal(parseSnapshotTree('fatal: not a git repository\n'), null)
  assert.equal(parseSnapshotTree(''), null)
})

test('quoteShell survives single quotes in paths', () => {
  assert.equal(quoteShell("it's"), `'it'\\''s'`)
})

test('summarizeChanges reads git name-status and numstat output', () => {
  const summary = summarizeChanges({
    nameStatusText: ['M\tsrc/App.tsx', 'A\tsrc/lib/changes.ts', 'D\tremoved.ts', 'R100\told/name.ts\tnew/name.ts'].join('\n'),
    numStatText: ['12\t3\tsrc/App.tsx', '40\t0\tsrc/lib/changes.ts', '0\t7\tremoved.ts', '0\t0\told/name.ts => new/name.ts'].join('\n'),
  })

  assert.equal(summary.filesChanged, 4)
  assert.equal(summary.insertions, 52)
  assert.equal(summary.deletions, 10)
  assert.equal(summary.truncated, false)
  assert.deepEqual(summary.files, [
    { path: 'src/App.tsx', status: 'modified' },
    { path: 'src/lib/changes.ts', status: 'new' },
    { path: 'removed.ts', status: 'deleted' },
    { path: 'new/name.ts', status: 'renamed' },
  ])
})

test('summarizeChanges reports nothing for an unchanged tree', () => {
  assert.deepEqual(summarizeChanges({ nameStatusText: '', numStatText: '' }), {
    files: [],
    filesChanged: 0,
    insertions: null,
    deletions: null,
    truncated: false,
  })
})

test('binary-only changes keep the file but report no line counts', () => {
  const summary = summarizeChanges({ nameStatusText: 'M\tlogo.png', numStatText: '-\t-\tlogo.png' })
  assert.equal(summary.filesChanged, 1)
  assert.equal(summary.insertions, null)
  assert.equal(summary.deletions, null)
})

test('mixed binary and text changes only sum the text lines', () => {
  const summary = summarizeChanges({
    nameStatusText: 'M\tlogo.png\nM\treadme.md',
    numStatText: '-\t-\tlogo.png\n4\t1\treadme.md',
  })
  assert.equal(summary.insertions, 4)
  assert.equal(summary.deletions, 1)
})

test('summarizeChanges truncates large lists but keeps the real count', () => {
  const nameStatusText = Array.from({ length: 5 }, (_, i) => `A\tfile-${i}.ts`).join('\n')
  const summary = summarizeChanges({ nameStatusText, maxFiles: 2 })
  assert.equal(summary.files.length, 2)
  assert.equal(summary.filesChanged, 5)
  assert.equal(summary.truncated, true)
})

function changes(overrides: Partial<TaskChanges> = {}): TaskChanges {
  return { files: [], filesChanged: 0, insertions: null, deletions: null, truncated: false, ...overrides }
}

test('change headline uses honest Arabic copy for every count', () => {
  assert.equal(changeHeadline(changes()), 'لم يغيّر الوكيل أي ملف في هذه المهمة.')
  assert.equal(changeHeadline(changes({ filesChanged: 1 })), 'غيّر الوكيل ملفًا واحدًا')
  assert.equal(changeHeadline(changes({ filesChanged: 2 })), 'غيّر الوكيل ملفين')
  assert.equal(changeHeadline(changes({ filesChanged: 4 })), 'غيّر الوكيل 4 ملفات')
  assert.equal(changeHeadline(changes({ filesChanged: 12 })), 'غيّر الوكيل 12 ملفًا')
})

test('change totals only show numbers that were actually measured', () => {
  assert.equal(changeTotals(changes()), '')
  assert.equal(changeTotals(changes({ insertions: 5 })), '+5')
  assert.equal(changeTotals(changes({ insertions: 5, deletions: 2 })), '+5 / -2')
  assert.equal(changeTotals(changes({ deletions: 2 })), '-2')
})

test('unknown change statuses fall back to a neutral label', () => {
  assert.equal(changeStatusLabel('new'), 'جديد')
  assert.equal(changeStatusLabel('modified'), 'معدّل')
  assert.equal(changeStatusLabel('weird'), 'متغيّر')
})

test('asTaskChanges accepts a well formed payload and drops junk', () => {
  const parsed = asTaskChanges({
    files: [{ path: 'a.ts', status: 'modified' }, { path: 5, status: 'new' }, null, { path: 'b.ts' }],
    filesChanged: 1,
    insertions: 3,
    deletions: 'nope',
    truncated: true,
  })
  assert.deepEqual(parsed, {
    files: [{ path: 'a.ts', status: 'modified' }],
    filesChanged: 1,
    insertions: 3,
    deletions: null,
    truncated: true,
  })
})

test('asTaskChanges rejects payloads that are not change summaries', () => {
  assert.equal(asTaskChanges(null), null)
  assert.equal(asTaskChanges(undefined), null)
  assert.equal(asTaskChanges('text'), null)
  assert.equal(asTaskChanges({}), null)
  assert.equal(asTaskChanges({ files: [] }), null)
  assert.equal(asTaskChanges({ files: [], filesChanged: '2' }), null)
})
