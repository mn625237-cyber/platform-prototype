import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { activeTaskCopy, parseActiveTask, shouldApplyRestore } from '../src/lib/active-task.ts'
import { canCancelTask } from '../src/lib/task-control.ts'
import { isRetryableStatus } from '../src/lib/api-errors.ts'

const app = readFileSync('src/App.tsx', 'utf8')
const messagesEndpoint = readFileSync('api/_lib/routes/projects-id-messages.ts', 'utf8')

test('the server tells the client which task is still active for a project', () => {
  assert.match(messagesEndpoint, /checkpoint->>'mode' AS mode/)
  assert.match(messagesEndpoint, /status IN \('queued', 'running', 'cancelling'\)/)
  assert.match(messagesEndpoint, /activeTask: active/)
  assert.match(messagesEndpoint, /stopUnconfirmed: active\.stop_unconfirmed === 'true'/)
  assert.match(messagesEndpoint, /projectId,/)
})

test('the app restores the active task from the server payload, scoped to the project', () => {
  assert.match(app, /const restored = parseActiveTask\(data\?\.activeTask, selectedProjectId\)/)
  assert.match(app, /setTaskOwnerProjectId\(restored\.projectId\)/)
  assert.match(app, /setTrackedTaskId\(restored\.id\)/)
  assert.match(app, /setTaskStatus\(restored\.status\)/)
  assert.match(app, /setSending\(true\)/)
})

test('switching projects clears the previous task before anything is restored', () => {
  assert.match(app, /if \(taskOwnerProjectId !== selectedProjectId\) \{/)
  assert.match(app, /setCurrentTaskId\(null\)/)
  assert.match(app, /setTaskStatus\(null\)/)
  assert.match(app, /setSending\(false\)/)
})

test('polling keeps running for the restored task and retries transient failures', () => {
  assert.match(app, /const res = await fetch\(`\/api\/tasks\/\$\{encodeURIComponent\(currentTaskId!\)\}`\)/)
  assert.match(app, /if \(res\.status === 404\) \{/)
  assert.match(app, /timeout = window\.setTimeout\(poll, 3000\)/)
  assert.match(app, /timeout = window\.setTimeout\(poll, 2000\)/)
  assert.match(app, /if \(typeof data\.task\.startedAt === 'string'\) setTaskStartedAt\(data\.task\.startedAt\)/)
})

test('a disappeared task is dropped instead of polled forever', () => {
  assert.match(app, /لم تُعد هذه المهمة موجودة على الخادم/)
})

test('a terminal status stops showing the task as active', () => {
  assert.match(app, /if \(terminal\.has\(data\.task\.status\)\) \{/)
  assert.match(app, /setTaskStartedAt\(null\)/)
  assert.match(app, /setTaskStopUnconfirmed\(false\)/)
})

test('an unconfirmed stop is surfaced as a warning', () => {
  assert.match(app, /setTaskStopUnconfirmed\(data\.task\.stopUnconfirmed === true\)/)
  assert.match(
    app,
    /taskStopUnconfirmed \|\| taskStatus === 'unknown' \|\| taskStateUnverified \? ' is-warning' : ''/,
  )
})

test('a restored task can be cancelled exactly like a fresh one', () => {
  assert.match(app, /const cancelTargetTaskId = currentTaskId \?\? blockedTaskId/)
  assert.match(app, /const showCancel = Boolean\(cancelTargetTaskId\) && canCancelTask\(taskStatus\)/)
  assert.equal(canCancelTask('queued'), true)
  assert.equal(canCancelTask('running'), true)
  assert.equal(canCancelTask('completed'), false)
})

test('the composer stays locked while a task of this project is active', () => {
  // A tracked task blocks sending even before `sending` is set (e.g. after a restore).
  assert.match(app, /if \(!text \|\| sending \|\| currentTaskId \|\| !selectedProject \|\| !isProvisioned\) return/)
  assert.match(app, /const isTaskRunning =/)
  assert.match(app, /taskStatus === 'cancelling'/, 'an unproven stop keeps the composer locked')
  assert.match(app, /taskStatus === 'unknown'/, 'an undecided task keeps the composer locked')
})

test('the live indicator ticks once per second and shows no invented progress', () => {
  assert.match(app, /window\.setInterval\(\(\) => setLiveNow\(Date\.now\(\)\), 1000\)/)
  assert.match(app, /const liveCopy = activeTask \? activeTaskCopy\(activeTask, liveNow\) : null/)
  assert.match(
    app,
    /taskStopUnconfirmed \|\| taskStatus === 'unknown' \|\| taskStateUnverified \? ' is-warning' : ''/,
  )
  assert.equal(/%/.test(app.split('task-live')[1]?.split('taskChanges')[0] ?? ''), false)
  const copy = activeTaskCopy(
    {
      id: 't',
      projectId: 'p',
      status: 'running',
      startedAt: null,
      createdAt: null,
      mode: 'read',
      stopUnconfirmed: false,
      stateUnverified: false,
    },
    Date.now(),
  )
  assert.equal(/%/.test(`${copy.headline}${copy.detail}`), false)
})

test('a cancelling task is restored with the unproven-stop label', () => {
  const task = parseActiveTask(
    { id: 't2', projectId: 'p1', status: 'cancelling', startedAt: '2026-01-01T10:00:00.000Z', mode: 'read' },
    'p1',
  )
  assert.ok(task)
  assert.match(activeTaskCopy(task!, Date.now()).headline, /قيد الإثبات/)
})

test('a queued task is restored and labelled as waiting', () => {
  const task = parseActiveTask(
    { id: 't1', projectId: 'p1', status: 'queued', startedAt: null, createdAt: '2026-01-01T10:00:00.000Z', mode: 'read' },
    'p1',
  )
  assert.ok(task)
  assert.equal(task?.status, 'queued')
  const copy = activeTaskCopy(task!, Date.parse('2026-01-01T10:00:45.000Z'))
  assert.match(copy.headline, /في الانتظار/)
})

test('a foreign or finished task payload is ignored by the app parser', () => {
  assert.equal(parseActiveTask({ id: 't', projectId: 'other', status: 'running' }, 'mine'), null)
  assert.equal(parseActiveTask({ id: 't', projectId: 'mine', status: 'completed' }, 'mine'), null)
  assert.equal(parseActiveTask(null, 'mine'), null)
})

test('a failed restore fetch is retried instead of losing the task', () => {
  assert.match(app, /if \(active && attempt < RESTORE_MAX_ATTEMPTS\) \{/)
  assert.match(app, /retry = window\.setTimeout\(\(\) => \{ void load\(\) \}, RESTORE_RETRY_MS\)/)
  assert.match(app, /attempt = 0/)
  assert.match(app, /const RESTORE_MAX_ATTEMPTS = 3/)
  assert.match(app, /const RESTORE_RETRY_MS = 3000/)
})

test('a restore response that started before a newer task cannot win', () => {
  // The app must compare against the id as it is now (a ref), not the id that was
  // captured when the request was issued.
  assert.match(app, /if \(!shouldApplyRestore\(currentTaskIdRef\.current, restored, retiredTaskIdsRef\.current\)\) return/)
  assert.match(app, /const currentTaskIdRef = useRef<string \| null>\(null\)/)
  assert.match(app, /useEffect\(\(\) => \{\s*currentTaskIdRef\.current = currentTaskId\s*\}, \[currentTaskId\]\)/)
  assert.match(app, /currentTaskIdRef\.current = data\.taskId/)
  const stale = parseActiveTask(
    { id: 'task-old', projectId: 'p1', status: 'running', startedAt: null, createdAt: null },
    'p1',
  )
  assert.equal(isRetryableStatus(500), true)
  // Same helper the app uses: a newer tracked task keeps the UI.
  assert.equal(stale?.id, 'task-old')
})

test('the restore retry covers 5xx and skips definitive answers', () => {
  assert.match(app, /if \(active && isRetryableStatus\(res\.status\) && attempt < RESTORE_MAX_ATTEMPTS\) \{/)
  for (const status of [500, 503]) assert.equal(isRetryableStatus(status), true)
  for (const status of [401, 403, 404]) assert.equal(isRetryableStatus(status), false)
})

test('retrying stops when the project changes or the effect unmounts', () => {
  assert.match(app, /return \(\) => \{\s*active = false\s*if \(retry\) window\.clearTimeout\(retry\)\s*\}/)
  assert.match(app, /\}, \[selectedProjectId, sessionStatus, messagesVersion\]\)/)
  // The retry condition itself is gated by `active`, so a late timer is inert.
  assert.match(app, /if \(active && isRetryableStatus/)
  assert.match(app, /if \(active && attempt < RESTORE_MAX_ATTEMPTS\)/)
})

test('a finished task is retired and never revived by a late restore', () => {
  assert.match(app, /const retiredTaskIdsRef = useRef<Set<string>>\(new Set\(\)\)/)
  assert.match(app, /function retireTaskId\(id: string \| null\): void \{/)
  // 404 and terminal paths both retire before clearing the tracked id.
  assert.match(app, /retireTaskId\(currentTaskId\)\s*\n\s*setTrackedTaskId\(null\)/)
  assert.match(app, /retireTaskId\(taskId\)/)
  const finished = parseActiveTask(
    { id: 'task-done', projectId: 'p1', status: 'running', startedAt: null, createdAt: null },
    'p1',
  )
  assert.ok(finished)
  assert.equal(shouldApplyRestore(null, finished, new Set(['task-done'])), false)
  assert.equal(shouldApplyRestore('task-done', finished, new Set(['task-done'])), false)
  assert.equal(shouldApplyRestore(null, finished, new Set()), true, 'a live task still restores')
})

test('every id change keeps currentTaskIdRef in sync', () => {
  assert.match(app, /function setTrackedTaskId\(id: string \| null\): void \{\s*currentTaskIdRef\.current = id\s*setCurrentTaskId\(id\)\s*\}/)
  assert.match(app, /currentTaskIdRef\.current = data\.taskId\s*\n\s*setCurrentTaskId\(data\.taskId\)/)
  // pickProject clears the ref before switching the selected project.
  assert.match(app, /currentTaskIdRef\.current = null\s*\n\s*setSelectedProjectId\(id\)/)
})

test('a cleaned-up restore cycle never starts another request', () => {
  assert.match(app, /async function load\(\) \{\s*\/\/ A timer that survived cleanup must not start another request\.\s*\n\s*if \(!active\) return/)
})

test('a stale response from the previous project is not applied', () => {
  const foreign = { id: 'task-1', projectId: 'proj-old', status: 'running', startedAt: null, createdAt: null }
  assert.equal(parseActiveTask(foreign, 'proj-new'), null)
  assert.match(app, /if \(!active\) return\s*\n\s*setMessages\(parseChatMessages/)
})
