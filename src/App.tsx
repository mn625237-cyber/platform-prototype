import { useEffect, useRef, useState } from 'react'
import './App.css'
import {
  Activity, AlertTriangle, ArrowUp, Bot, Eye, FileDiff, FolderKanban,
  LogOut, Menu, MessageSquare, Mic, Monitor, Moon, Paperclip, Play,
  Settings, Sparkles, Square, Sun, Wrench, X,
} from 'lucide-react'
import { applyResolvedTheme, useResolvedTheme, useThemeMode } from './theme'
import { IntegrationsScreen } from './features/integrations/IntegrationsScreen'
import { ConnectionsScreen } from './features/connections/ConnectionsScreen'
import {
  activeTaskCopy,
  parseActiveTask,
  shouldApplyRestore,
  type ActiveTask,
  type ActiveTaskStatus,
} from './lib/active-task'
import { describeApiError, describeNetworkError, isRetryableStatus } from './lib/api-errors'
import { parseChatMessages, type ChatMessage } from './lib/chat'
import { deriveEngineState, ENGINE_STATE_COPY } from './lib/engine-state'
import { asTaskChanges, changeHeadline, changeStatusLabel, changeTotals, type TaskChanges } from './lib/changes'
import { publishRefusalMessage, requestTaskPublish } from './lib/task-control'
import { canCancelTask, requestTaskCancel, taskOutcomeNotice } from './lib/task-control'
import {
  DEFAULT_PROVIDER,
  PROVIDERS,
  defaultModelFor,
  modelLabel,
  modelsFor,
  providerOption,
  requiresPaidConsent,
  type ProviderId,
} from './lib/models'

type CloudProject = {
  id: string
  name: string
  fullName: string
  owner: string
  private: boolean
  defaultBranch: string
  updatedAt: string | null
  provisioned: boolean
  hasSession: boolean
}

type UIProject = CloudProject & { displayName: string; color: string }
type NavKey = 'chat' | 'projects' | 'tools' | 'activity' | 'settings'
type SessionStatus = 'loading' | 'ready' | 'needs-provision' | 'no-project' | 'unknown' | 'reauth'
type AuthStatus = 'loading' | 'authenticated' | 'unauthenticated'

const PROJECT_COLORS = ['#3b82f6', '#22c55e', '#f59e0b', '#a78bfa', '#06b6d4', '#ec4899']

function toUIProject(p: CloudProject, idx: number): UIProject {
  return { ...p, displayName: p.name.replace(/-/g, ' '), color: PROJECT_COLORS[idx % PROJECT_COLORS.length] }
}

// Restoring a task is worth a few retries, but never an unbounded loop.
const RESTORE_MAX_ATTEMPTS = 3
const RESTORE_RETRY_MS = 3000

function App() {
  const [themeMode, setThemeMode] = useThemeMode()
  const resolvedTheme = useResolvedTheme(themeMode)
  useEffect(() => { applyResolvedTheme(resolvedTheme) }, [resolvedTheme])

  const [authStatus, setAuthStatus] = useState<AuthStatus>('loading')
  const [user, setUser] = useState<{ id: number; login: string } | null>(null)

  const [activeNav, setActiveNav] = useState<NavKey>('chat')
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null)
  const [sidebarOpen, setSidebarOpen] = useState(false)

  const [projects, setProjects] = useState<UIProject[]>([])
  const [projectsLoading, setProjectsLoading] = useState(false)
  const [projectsError, setProjectsError] = useState('')
  const [reauthRequired, setReauthRequired] = useState(false)

  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [message, setMessage] = useState('')
  const [sending, setSending] = useState(false)
  const [chatError, setChatError] = useState('')

  const [currentTaskId, setCurrentTaskId] = useState<string | null>(null)
  const [taskStatus, setTaskStatus] = useState<string | null>(null)
  const [taskMode, setTaskMode] = useState<'read' | 'write'>('read')
  const [taskChanges, setTaskChanges] = useState<TaskChanges | null>(null)
  const [provider, setProvider] = useState<ProviderId>(DEFAULT_PROVIDER)
  const [model, setModel] = useState<string>(defaultModelFor(DEFAULT_PROVIDER))
  const [paidConsent, setPaidConsent] = useState(false)
  const [taskProvider, setTaskProvider] = useState<string | null>(null)
  const [taskModel, setTaskModel] = useState<string | null>(null)
  const [taskNotice, setTaskNotice] = useState('')
  const [taskNeedsAttention, setTaskNeedsAttention] = useState(false)
  const [pollNonce, setPollNonce] = useState(0)
  const [blockedTaskId, setBlockedTaskId] = useState<string | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [publishBranch, setPublishBranch] = useState('')
  const [publishing, setPublishing] = useState(false)
  const [publishNotice, setPublishNotice] = useState('')
  const [publishedUrl, setPublishedUrl] = useState('')
  const [messagesVersion, setMessagesVersion] = useState(0)
  const [taskStartedAt, setTaskStartedAt] = useState<string | null>(null)
  const [taskStopUnconfirmed, setTaskStopUnconfirmed] = useState(false)
  const [taskStateUnverified, setTaskStateUnverified] = useState(false)
  const [liveNow, setLiveNow] = useState(() => Date.now())

  const [provisioning, setProvisioning] = useState(false)
  const [provisionError, setProvisionError] = useState('')

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  // The restore fetch outlives a single render, so the decision needs the id as
  // it is right now, not the id captured when the request was issued.
  const currentTaskIdRef = useRef<string | null>(null)
  // Ids already observed as finished: a late restore response must not revive them.
  const retiredTaskIdsRef = useRef<Set<string>>(new Set())
  const [taskOwnerProjectId, setTaskOwnerProjectId] = useState<string | null>(null)

  function setTrackedTaskId(id: string | null): void {
    currentTaskIdRef.current = id
    setCurrentTaskId(id)
  }

  function retireTaskId(id: string | null): void {
    if (id) retiredTaskIdsRef.current.add(id)
  }

  // Mirrored in an effect so the ref never lags behind a committed state change.
  useEffect(() => {
    currentTaskIdRef.current = currentTaskId
  }, [currentTaskId])

  // A different project must never inherit the previous project's task state.
  if (taskOwnerProjectId !== selectedProjectId) {
    setTaskOwnerProjectId(selectedProjectId)
    if (currentTaskId || taskStatus || sending) {
      setCurrentTaskId(null)
      setTaskStatus(null)
      setTaskStartedAt(null)
      setTaskStopUnconfirmed(false)
      setTaskStateUnverified(false)
      setSending(false)
      setTaskNotice('')
      setTaskChanges(null)
      setBlockedTaskId(null)
    }
  }

  const selectedProject = selectedProjectId
    ? projects.find((p) => p.id === selectedProjectId) || null
    : null
  const isProvisioned = Boolean(selectedProject?.provisioned)

  const sessionStatus: SessionStatus =
    projectsLoading && !selectedProject ? 'loading'
    : reauthRequired ? 'reauth'
    : projectsError && !selectedProject ? 'unknown'
    : !selectedProjectId ? 'no-project'
    : !selectedProject ? 'unknown'
    : !isProvisioned ? 'needs-provision'
    : 'ready'

  const engineState = deriveEngineState({ hasProject: Boolean(selectedProject), isProvisioned })
  const engineCopy = ENGINE_STATE_COPY[engineState]

  useEffect(() => {
    let active = true
    async function check() {
      try {
        const res = await fetch('/api/auth/me')
        if (!active) return
        if (res.ok) {
          const data = await res.json()
          setUser(data.user)
          setAuthStatus('authenticated')
        } else {
          setAuthStatus('unauthenticated')
        }
      } catch {
        if (active) setAuthStatus('unauthenticated')
      }
    }
    void check()
    return () => { active = false }
  }, [])

  useEffect(() => {
    if (authStatus !== 'authenticated') return
    if (reauthRequired) return
    let active = true
    async function load() {
      setProjectsLoading(true)
      try {
        const res = await fetch('/api/projects')
        const payload = (await res.json().catch(() => null)) as { projects?: CloudProject[]; error?: string } | null
        if (!active) return
        if (res.status === 401 && payload?.error === 'reauth_required') {
          setReauthRequired(true)
          setProjects([])
          setProjectsError('انتهت صلاحية الوصول إلى GitHub. أعد تسجيل الدخول للمتابعة.')
          return
        }
        if (!res.ok) throw new Error('load failed')
        const list: UIProject[] = (payload?.projects || []).map(toUIProject)
        setProjects(list)
        setProjectsError('')
      } catch {
        if (active) setProjectsError('تعذّر تحميل المشروعات. تحقق من الاتصال ثم أعد المحاولة.')
      } finally {
        if (active) setProjectsLoading(false)
      }
    }
    void load()
    const timer = window.setInterval(load, 60000)
    return () => { active = false; window.clearInterval(timer) }
  }, [authStatus, reauthRequired])

  useEffect(() => {
    let active = true
    let attempt = 0
    let retry: number | undefined
    async function load() {
      // A timer that survived cleanup must not start another request.
      if (!active) return
      if (!selectedProjectId || sessionStatus !== 'ready') {
        if (active) {
          setMessages([])
          setTaskChanges(null)
          setTaskNotice('')
          setBlockedTaskId(null)
        }
        return
      }
      try {
        const res = await fetch(`/api/projects/${encodeURIComponent(selectedProjectId)}/messages`)
        if (!res.ok) {
          if (active && isRetryableStatus(res.status) && attempt < RESTORE_MAX_ATTEMPTS) {
            attempt += 1
            retry = window.setTimeout(() => { void load() }, RESTORE_RETRY_MS)
          }
          return
        }
        attempt = 0
        const data = (await res.json().catch(() => null)) as {
          messages?: unknown
          changes?: unknown
          activeTask?: unknown
        } | null
        if (!active) return
        setMessages(parseChatMessages(data?.messages))
        setTaskChanges(asTaskChanges(data?.changes))
        const restored = parseActiveTask(data?.activeTask, selectedProjectId)
        // A response issued before a newer task was submitted must not win, and a
        // finished task must never be revived by a late response.
        if (!shouldApplyRestore(currentTaskIdRef.current, restored, retiredTaskIdsRef.current)) return
        // Resume polling and keep the composer locked, exactly as if this task
        // had just been submitted from this tab.
        setTaskOwnerProjectId(restored.projectId)
        setTrackedTaskId(restored.id)
        setTaskStatus(restored.status)
        setTaskStartedAt(restored.startedAt ?? restored.createdAt)
        setTaskStopUnconfirmed(restored.stopUnconfirmed)
        setTaskStateUnverified(restored.stateUnverified)
        if (restored.mode) setTaskMode(restored.mode)
        setSending(true)
      } catch {
        // A reload may be the only chance to learn about a running task, so a
        // transient failure is retried before falling back to the slow refresh.
        if (active && attempt < RESTORE_MAX_ATTEMPTS) {
          attempt += 1
          retry = window.setTimeout(() => { void load() }, RESTORE_RETRY_MS)
        }
      }
    }
    void load()
    return () => {
      active = false
      if (retry) window.clearTimeout(retry)
    }
  }, [selectedProjectId, sessionStatus, messagesVersion])

  useEffect(() => {
    if (!currentTaskId) return
    let active = true
    const terminal = new Set(['completed', 'failed', 'cancelled'])
    let timeout: number | undefined
    async function poll() {
      if (!active) return
      try {
        const res = await fetch(`/api/tasks/${encodeURIComponent(currentTaskId!)}`)
        if (res.status === 404) {
          // The task is gone for good: drop it instead of polling forever.
          if (active) {
            setSending(false)
            retireTaskId(currentTaskId)
            setTrackedTaskId(null)
            setTaskStatus(null)
            setTaskStartedAt(null)
            setTaskStopUnconfirmed(false)
            setTaskStateUnverified(false)
            setTaskNotice('لم تُعد هذه المهمة موجودة على الخادم. يمكنك إرسال مهمة جديدة.')
          }
          return
        }
        if (!res.ok) {
          // Transient failure (network, 5xx): keep the task id and retry.
          if (active) timeout = window.setTimeout(poll, 3000)
          return
        }
        const data = await res.json()
        if (!active) return
        setTaskStatus(data.task.status)
        if (typeof data.task.startedAt === 'string') setTaskStartedAt(data.task.startedAt)
        setTaskStopUnconfirmed(data.task.stopUnconfirmed === true)
        setTaskStateUnverified(data.task.stateUnverified === true)
        if (typeof data.task.provider === 'string') setTaskProvider(data.task.provider)
        if (typeof data.task.model === 'string') setTaskModel(data.task.model)
        if (Array.isArray(data.messages)) setMessages(parseChatMessages(data.messages))
        if (terminal.has(data.task.status)) {
          setTaskNeedsAttention(false)
          setTaskChanges(asTaskChanges(data.task.changes))
          setTaskNotice(taskOutcomeNotice({ status: data.task.status, error: data.task.error ?? null }))
          setSending(false)
          retireTaskId(currentTaskId)
          setTrackedTaskId(null)
          setTaskStatus(null)
          setTaskStartedAt(null)
          setTaskStopUnconfirmed(false)
          setTaskStateUnverified(false)
          return
        }
        if (active) timeout = window.setTimeout(poll, 2000)
      } catch {
        if (active) timeout = window.setTimeout(poll, 3000)
      }
    }
    void poll()
    return () => {
      active = false
      if (timeout) window.clearTimeout(timeout)
    }
  }, [currentTaskId, pollNonce])

  // A one-second clock keeps the elapsed label honest without refetching.
  useEffect(() => {
    if (taskStatus !== 'queued' && taskStatus !== 'running' && taskStatus !== 'cancelling') return
    const id = window.setInterval(() => setLiveNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [taskStatus, currentTaskId])

  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, 200) + 'px'
  }, [message])

  async function sendMessage() {
    const text = message.trim()
    if (!text || sending || currentTaskId || !selectedProject || !isProvisioned) return
    if (requiresPaidConsent(provider) && !paidConsent) {
      setChatError('DeepSeek مزوّد مدفوع حسب الاستخدام. أكّد الموافقة على هذه المهمة قبل التشغيل.')
      return
    }
    setSending(true)
    setChatError('')
    setTaskChanges(null)

    const idempotencyKey = (typeof crypto !== 'undefined' && 'randomUUID' in crypto)
      ? crypto.randomUUID()
      : `k-${Date.now()}-${Math.random().toString(36).slice(2)}`

    try {
      const res = await fetch('/api/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: selectedProject.id,
          prompt: text,
          idempotencyKey,
          mode: taskMode,
          provider,
          model,
          paidConsent: requiresPaidConsent(provider) ? paidConsent : false,
        }),
      })
      const data = (await res.json().catch(() => null)) as {
        message?: unknown
        error?: unknown
        activeTaskId?: unknown
        taskId?: unknown
        status?: unknown
        provider?: unknown
        model?: unknown
      } | null
      if ((res.status === 409 || res.status === 503) && typeof data?.message === 'string') {
        setChatError(describeApiError({ status: res.status, error: data.message, context: 'send' }))
        if (typeof data.activeTaskId === 'string') setBlockedTaskId(data.activeTaskId)
        setSending(false)
        return
      }
      if (!res.ok) {
        setChatError(describeApiError({ status: res.status, error: data?.error, context: 'send' }))
        setSending(false)
        return
      }
      if (typeof data?.taskId !== 'string') {
        setChatError(describeApiError({ status: res.status, error: data?.error, context: 'send' }))
        setSending(false)
        return
      }
      setMessage('')
      setTaskNotice('')
      setTaskNeedsAttention(false)
      setBlockedTaskId(null)
      setTaskOwnerProjectId(selectedProject.id)
      currentTaskIdRef.current = data.taskId
      setCurrentTaskId(data.taskId)
      setTaskStatus(typeof data.status === 'string' ? data.status : 'queued')
      setTaskProvider(typeof data.provider === 'string' ? data.provider : provider)
      setTaskModel(typeof data.model === 'string' ? data.model : model)
    } catch {
      setChatError(describeNetworkError('send'))
      setSending(false)
    }
  }

  // Publishing is the human approval: the button sends approve=true with a new branch
  // name, and the server creates the branch, the commit and the pull request.
  async function publishTask(taskId: string) {
    if (publishing) return
    const branch = (publishBranch || `platform/run-${taskId.slice(0, 8)}`).trim()
    setPublishing(true)
    setPublishNotice('')
    setPublishedUrl('')
    try {
      const outcome = await requestTaskPublish(taskId, { branch })
      if (outcome.kind === 'published') {
        setPublishedUrl(outcome.prUrl)
        setPublishNotice(`أُنشئ طلب الدمج من ${outcome.files} ملفًا على ${outcome.branch}.`)
      } else if (outcome.kind === 'refused') {
        setPublishNotice(publishRefusalMessage(outcome.reason))
      } else {
        setPublishNotice(outcome.message)
      }
    } finally {
      setPublishing(false)
    }
  }

  async function cancelTask(taskId: string) {
    if (cancelling) return
    setCancelling(true)
    setChatError('')
    try {
      const outcome = await requestTaskCancel(taskId)
      if (outcome.kind === 'cancelled') {
        setTaskNeedsAttention(false)
        retireTaskId(taskId)
        if (currentTaskId === taskId) {
          setTrackedTaskId(null)
          setTaskStatus(null)
          setSending(false)
        }
        setBlockedTaskId(null)
        // A 2xx can also mean the task finished before this cancel arrived, so the
        // notice must report the real outcome instead of claiming a stop.
        const finalized =
          outcome.status === 'completed' || outcome.status === 'failed' ? outcome.status : 'cancelled'
        setTaskNotice(
          finalized === 'cancelled'
            ? 'أُلغيت المهمة وتوقف الوكيل.'
            : taskOutcomeNotice({ status: finalized }) || 'انتهت المهمة قبل وصول طلب الإلغاء؛ لم يُلغَ شيء.',
        )
        setMessagesVersion((value) => value + 1)
        return
      }
      if (outcome.kind === 'error') {
        setChatError(outcome.message)
        return
      }
      // Still running (or the stop is not proven yet): the task keeps the project.
      setTaskNeedsAttention(outcome.needsAttention)
      if (outcome.needsAttention) {
        // A stuck stop is not a transient error: it needs the user to act.
        setTaskNotice(outcome.message)
        setTaskStatus(outcome.status ?? 'cancelling')
        setMessagesVersion((value) => value + 1)
      } else {
        setChatError(outcome.message)
      }
    } finally {
      setCancelling(false)
    }
  }

  async function handleProvision() {
    if (provisioning || !selectedProject) return
    setProvisioning(true)
    setProvisionError('')
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(selectedProject.id)}/provision`, { method: 'POST' })
      if (res.status === 401) {
        setReauthRequired(true)
        setProvisionError('')
        setProjects([])
        setProjectsError('انتهت صلاحية الوصول إلى GitHub. أعد تسجيل الدخول للمتابعة.')
        return
      }
      const data = (await res.json().catch(() => null)) as { provisioned?: boolean; error?: unknown } | null
      if (!res.ok || !data?.provisioned) {
        setProvisionError(describeApiError({ status: res.status, error: data?.error, context: 'provision' }))
        return
      }
      const pr = await fetch('/api/projects')
      if (!pr.ok) {
        setProvisionError('تم إنشاء البيئة، لكن تعذّر تحديث قائمة المشروعات. أعد تحميل الصفحة للمتابعة.')
        return
      }
      const pd = await pr.json()
      const list: UIProject[] = (pd.projects || []).map(toUIProject)
      setProjects(list)
    } catch {
      setProvisionError(describeNetworkError('provision'))
    } finally {
      setProvisioning(false)
    }
  }

  async function handleLogout() {
    try { await fetch('/api/auth/logout', { method: 'POST' }) } catch { /* ignore */ }
    window.location.href = '/'
  }

  function navigate(next: NavKey) {
    setActiveNav(next)
    setSidebarOpen(false)
  }

  function pickProject(id: string) {
    currentTaskIdRef.current = null
    setSelectedProjectId(id)
    setActiveNav('chat')
    setSidebarOpen(false)
    setMessages([])
    setChatError('')
    setCurrentTaskId(null)
    setTaskStatus(null)
    setTaskChanges(null)
    setSending(false)
  }

  if (authStatus === 'loading') {
    return (
      <div className="login-screen" dir="rtl">
        <div className="login-card">
          <span className="spinner" />
          <span>جارٍ التحقق...</span>
        </div>
      </div>
    )
  }

  if (authStatus === 'unauthenticated') {
    return (
      <div className="login-screen" dir="rtl">
        <div className="login-card">
          <div className="hero-icon"><Sparkles size={26} /></div>
          <h1>منصتي</h1>
          <p>منصة تطوير ذكية — سجّل الدخول بـ GitHub للمتابعة.</p>
          <a href="/api/auth/login" className="btn-primary" style={{ textDecoration: 'none' }}>
            <Bot size={20} />
            <span>تسجيل الدخول بـ GitHub</span>
          </a>
        </div>
      </div>
    )
  }

  const navLabels: Record<NavKey, string> = {
    chat: 'المحادثة',
    projects: 'المشروعات',
    tools: 'الأدوات والتكاملات',
    activity: 'سجل النشاط',
    settings: 'الإعدادات',
  }

  const activeStatus: ActiveTaskStatus | null =
    taskStatus === 'queued' || taskStatus === 'running' || taskStatus === 'cancelling' || taskStatus === 'unknown'
      ? taskStatus
      : null
  const activeTask: ActiveTask | null = currentTaskId && activeStatus
    ? {
        id: currentTaskId,
        projectId: selectedProjectId ?? '',
        status: activeStatus,
        startedAt: taskStartedAt,
        createdAt: null,
        mode: taskMode,
        stopUnconfirmed: taskStopUnconfirmed,
        stateUnverified: taskStateUnverified,
      }
    : null
  const liveCopy = activeTask ? activeTaskCopy(activeTask, liveNow) : null

  const isTaskRunning =
    sending ||
    Boolean(currentTaskId) ||
    taskStatus === 'running' ||
    taskStatus === 'queued' ||
    taskStatus === 'cancelling' ||
    taskStatus === 'unknown'
  const cancelTargetTaskId = currentTaskId ?? blockedTaskId
  const showCancel = Boolean(cancelTargetTaskId) && canCancelTask(taskStatus)

  return (
    <div className="app-shell" dir="rtl">
      <div className={`backdrop ${sidebarOpen ? 'is-open' : ''}`} onClick={() => setSidebarOpen(false)} aria-hidden="true" />

      <aside className={`sidebar ${sidebarOpen ? 'is-open' : ''}`}>
        <div className="sidebar-header">
          <div className="brand">
            <div className="brand-icon"><Bot size={22} /></div>
            <div className="brand-copy">
              <strong>منصتي</strong>
              <span>{user?.login ? `@${user.login}` : 'بيئة التطوير الذكية'}</span>
            </div>
          </div>
          <button className="icon-btn" onClick={() => setSidebarOpen(false)} aria-label="إغلاق القائمة"><X size={20} /></button>
        </div>

        <div className="sidebar-section">
          <span className="section-label">مساحة العمل</span>
          <nav>
            <button className={`nav-item ${activeNav === 'chat' ? 'active' : ''}`} onClick={() => navigate('chat')}><MessageSquare size={18} /><span>المحادثة</span></button>
            <button className={`nav-item ${activeNav === 'projects' ? 'active' : ''}`} onClick={() => navigate('projects')}><FolderKanban size={18} /><span>المشروعات</span></button>
            <button className={`nav-item ${activeNav === 'tools' ? 'active' : ''}`} onClick={() => navigate('tools')}><Wrench size={18} /><span>الأدوات والتكاملات</span></button>
            <button className={`nav-item ${activeNav === 'activity' ? 'active' : ''}`} onClick={() => navigate('activity')}><Activity size={18} /><span>سجل النشاط</span></button>
          </nav>
        </div>

        <div className="sidebar-section projects-section">
          <div className="section-heading"><span className="section-label">مشروعاتك</span></div>
          <div className="project-list">
            {projectsLoading && <div className="hint">جارٍ تحميل المشروعات...</div>}
            {projectsError && <div className="hint error">{projectsError}</div>}
            {reauthRequired && (
              <a className="btn-secondary" href="/api/auth/login" style={{ textDecoration: 'none', marginTop: 8 }}>إعادة تسجيل الدخول</a>
            )}
            {projects.length === 0 && !projectsLoading && !projectsError && <div className="hint">لا توجد مستودعات.</div>}
            {projects.map((project) => (
              <button
                key={project.id}
                className={`project-item ${selectedProjectId === project.id ? 'selected' : ''}`}
                onClick={() => pickProject(project.id)}
              >
                <span className="project-dot" style={{ background: project.color }} />
                <span className="project-text">
                  <strong>{project.displayName}</strong>
                  <small>{project.private ? 'مستودع خاص' : 'مستودع عام'}{project.provisioned ? ' · مُجهَّز' : ''}</small>
                </span>
              </button>
            ))}
          </div>
        </div>

        <div className="sidebar-footer">
          <button className={`nav-item ${activeNav === 'settings' ? 'active' : ''}`} onClick={() => navigate('settings')}><Settings size={18} /><span>الإعدادات</span></button>
          <div className="engine-chip unknown" title={engineCopy.detail}>
            <span className="engine-dot" />
            <span>{engineCopy.label}</span>
          </div>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <button className="icon-btn menu-btn" onClick={() => setSidebarOpen(true)} aria-label="القائمة"><Menu size={20} /></button>
          <div className="breadcrumb">
            <span className="breadcrumb-nav">{navLabels[activeNav]}</span>
            {activeNav === 'chat' && selectedProject && (<><span className="breadcrumb-sep">/</span><strong>{selectedProject.displayName}</strong></>)}
          </div>
          <div className="engine-indicator unknown" title={engineCopy.detail}><span className="engine-dot" /></div>
        </header>

        {activeNav === 'chat' && (
          <section className="chat-screen">
            {sessionStatus === 'reauth' && (
              <div className="state-card error">
                <AlertTriangle size={22} />
                <strong>انتهت صلاحية الوصول إلى GitHub</strong>
                <p>سجّل الدخول من جديد لمتابعة العمل. لن تُعاد المحاولة تلقائيًا حتى تسجّل الدخول.</p>
                <a className="btn-secondary" href="/api/auth/login" style={{ textDecoration: 'none' }}>إعادة تسجيل الدخول</a>
              </div>
            )}

            {sessionStatus === 'loading' && (
              <div className="state-card loading">
                <span className="spinner" />
                <span>جارٍ تحميل المشروعات...</span>
              </div>
            )}

            {sessionStatus === 'no-project' && (
              <div className="empty-hero">
                <div className="hero-icon"><Sparkles size={26} /></div>
                <h2>اختر مشروعًا</h2>
                <p>اختر مشروعًا من القائمة الجانبية للبدء.</p>
              </div>
            )}

            {sessionStatus === 'unknown' && (
              <div className="state-card error">
                <AlertTriangle size={22} />
                <strong>تعذّر التحقق من المشروع</strong>
                <p>لم نتمكن من قراءة قائمة المشروعات. قد تكون الجلسة منتهية أو الخادم غير متاح، وستُعاد المحاولة تلقائيًا.</p>
              </div>
            )}

            {selectedProject && sessionStatus === 'needs-provision' && (
              <div className="state-card">
                <AlertTriangle size={22} />
                <strong>هذا المشروع غير مُجهَّز بعد</strong>
                <p>سيتم استنساخه داخل بيئة Sandbox لتتمكن من إرسال المهام.</p>
                <button className="btn-primary" onClick={() => void handleProvision()} disabled={provisioning}>
                  {provisioning ? 'جارٍ التجهيز...' : 'تجهيز المشروع السحابي'}
                </button>
                {provisionError && <p className="error-text">{provisionError}</p>}
              </div>
            )}

            {selectedProject && sessionStatus === 'ready' && messages.length === 0 && !isTaskRunning && (
              <div className="empty-hero">
                <div className="hero-icon"><Sparkles size={26} /></div>
                <h2>ماذا سنبني اليوم؟</h2>
                <p>اكتب مهمتك بالعربية وسيعمل الوكيل داخل مجلد المشروع.</p>
              </div>
            )}

            {messages.length > 0 && (
              <div className="messages">
                {messages.map((item) => (
                  <div key={item.id} className={`bubble-row ${item.role === 'user' ? 'user' : 'assistant'}`}>
                    {item.role === 'user' ? (
                      <div className="bubble user-bubble">{item.text}</div>
                    ) : (
                      <div className="assistant-content">
                        <div className="assistant-mark"><Bot size={16} /></div>
                        <div className="assistant-text">{item.text}</div>
                      </div>
                    )}
                  </div>
                ))}
                {isTaskRunning && (
                  <div className="bubble-row assistant">
                    <div className="assistant-content">
                      <div className="assistant-mark"><Bot size={16} /></div>
                      <div className="typing-indicator"><span></span><span></span><span></span></div>
                    </div>
                  </div>
                )}
              </div>
            )}

            {liveCopy && sessionStatus === 'ready' && (
              <div
                className={`task-live${taskStopUnconfirmed || taskStatus === 'unknown' || taskStateUnverified ? ' is-warning' : ''}`}
                role="status"
                aria-live="polite"
              >
                <div className="task-live-head">
                  <Activity size={16} />
                  <strong>{liveCopy.headline}</strong>
                  {liveCopy.elapsedText && <span className="task-live-time">{liveCopy.elapsedText}</span>}
                </div>
                <p className="task-live-detail">{liveCopy.detail}</p>
              </div>
            )}

            {taskChanges && sessionStatus === 'ready' && (
              <div className="changes-card">
                <div className="changes-head">
                  <FileDiff size={16} />
                  <strong>{changeHeadline(taskChanges)}</strong>
                  {changeTotals(taskChanges) && <span className="changes-total">{changeTotals(taskChanges)}</span>}
                </div>
                {taskChanges.files.length > 0 && (
                  <ul className="changes-list">
                    {taskChanges.files.map((file) => (
                      <li key={`${file.status}-${file.path}`}>
                        <span className={`change-status ${file.status}`}>{changeStatusLabel(file.status)}</span>
                        <code>{file.path}</code>
                      </li>
                    ))}
                  </ul>
                )}
                {taskChanges.truncated && (
                  <p className="hint">تُعرض أول {taskChanges.files.length} ملفات فقط.</p>
                )}
                {taskStatus === 'completed' && currentTaskId && (
                  <div className="publish-block">
                    <label htmlFor="publish-branch">اسم الفرع الجديد</label>
                    <input
                      id="publish-branch"
                      value={publishBranch}
                      onChange={(event) => setPublishBranch(event.target.value)}
                      placeholder={`platform/run-${String(currentTaskId).slice(0, 8)}`}
                      dir="ltr"
                    />
                    <button
                      type="button"
                      className="primary"
                      disabled={publishing}
                      onClick={() => void publishTask(currentTaskId)}
                    >
                      {publishing ? 'جارٍ النشر…' : 'أنشئ طلب دمج'}
                    </button>
                    <p className="hint">لا يُدفع إلى الفرع الافتراضي، ولا دمج تلقائي. الموافقة هي ضغطك هذا الزر.</p>
                    {publishNotice && <p className="hint">{publishNotice}</p>}
                    {publishedUrl && (
                      <a href={publishedUrl} target="_blank" rel="noreferrer">
                        افتح طلب الدمج
                      </a>
                    )}
                  </div>
                )}
              </div>
            )}

            {chatError && (
              <div className="chat-error"><AlertTriangle size={16} /><span>{chatError}</span></div>
            )}

            {taskModel && (
              <p className="task-meta">
                {providerOption((taskProvider === 'deepseek' ? 'deepseek' : 'openrouter') as ProviderId).label} ·{' '}
                {modelLabel((taskProvider === 'deepseek' ? 'deepseek' : 'openrouter') as ProviderId, taskModel)}
              </p>
            )}

            {taskNotice && !chatError && (
              <div className={`task-notice${taskNeedsAttention ? ' is-attention' : ''}`}>
                {taskNotice}
                {taskNeedsAttention && (
                  <button
                    type="button"
                    className="task-notice-action"
                    onClick={() => setPollNonce((value) => value + 1)}
                  >
                    إعادة فحص الحالة
                  </button>
                )}
              </div>
            )}

            {selectedProject && sessionStatus === 'ready' && (
              <div className="composer-wrap">
                <div className="composer">
                  <div className="provider-row">
                    <label className="provider-field">
                      <span>المزوّد</span>
                      <select
                        value={provider}
                        disabled={sending}
                        onChange={(e) => {
                          const next = e.target.value as ProviderId
                          setProvider(next)
                          setModel(defaultModelFor(next))
                          setPaidConsent(false)
                        }}
                      >
                        {PROVIDERS.map((option) => (
                          <option key={option.id} value={option.id}>{option.label}</option>
                        ))}
                      </select>
                    </label>
                    <label className="provider-field">
                      <span>النموذج</span>
                      <select value={model} disabled={sending} onChange={(e) => setModel(e.target.value)}>
                        {modelsFor(provider).map((item) => (
                          <option key={item.id} value={item.id}>{item.label}</option>
                        ))}
                      </select>
                    </label>
                  </div>
                  {requiresPaidConsent(provider) && (
                    <div className="paid-consent">
                      <p className="paid-warning">
                        <AlertTriangle size={14} />
                        <span>
                          DeepSeek المباشر مدفوع حسب الاستخدام على حسابك في DeepSeek (وليس عبر OpenRouter).
                          لا يوجد تحويل تلقائي إلى مزوّد آخر عند الفشل.
                        </span>
                      </p>
                      <label className="consent-row">
                        <input
                          type="checkbox"
                          checked={paidConsent}
                          disabled={sending}
                          onChange={(e) => setPaidConsent(e.target.checked)}
                        />
                        <span>أوافق على تكلفة هذه المهمة فقط</span>
                      </label>
                    </div>
                  )}
                  <div className="mode-switch" role="group" aria-label="وضع المهمة">
                    <button
                      type="button"
                      className={`mode-btn ${taskMode === 'read' ? 'active' : ''}`}
                      aria-pressed={taskMode === 'read'}
                      onClick={() => setTaskMode('read')}
                      disabled={sending}
                    >
                      <Eye size={14} /><span>تحليل فقط</span>
                    </button>
                    <button
                      type="button"
                      className={`mode-btn ${taskMode === 'write' ? 'active' : ''}`}
                      aria-pressed={taskMode === 'write'}
                      onClick={() => setTaskMode('write')}
                      disabled={sending}
                    >
                      <Play size={14} /><span>تنفيذ وتعديل</span>
                    </button>
                  </div>
                  {taskMode === 'write' && (
                    <p className="mode-hint">سيعدّل الوكيل ملفات المشروع داخل البيئة السحابية. لا يُنفّذ commit أو push.</p>
                  )}
                  <textarea
                    ref={textareaRef}
                    value={message}
                    onChange={(e) => setMessage(e.target.value)}
                    placeholder="اكتب رسالتك..."
                    rows={1}
                    disabled={sending}
                    aria-label="رسالتك"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault()
                        if (!sending && message.trim()) void sendMessage()
                      }
                    }}
                  />
                  <div className="composer-bar">
                    {showCancel && (
                      <button
                        type="button"
                        className="cancel-btn"
                        onClick={() => void cancelTask(cancelTargetTaskId as string)}
                        disabled={cancelling}
                        aria-label={cancelling ? 'جارٍ إيقاف المهمة' : 'إيقاف المهمة'}
                        title={cancelling ? 'جارٍ إيقاف المهمة' : 'إيقاف المهمة'}
                      >
                        <Square size={16} />
                        <span>{cancelling ? 'جارٍ الإيقاف...' : 'إيقاف المهمة'}</span>
                      </button>
                    )}
                    <button className="icon-btn" aria-label="إرفاق ملف (قريبًا)" title="قريبًا" disabled><Paperclip size={18} /></button>
                    <button className="icon-btn" aria-label="إدخال صوتي (قريبًا)" title="قريبًا" disabled><Mic size={18} /></button>
                    <button
                      className="send-btn"
                      onClick={() => void sendMessage()}
                      disabled={!message.trim() || sending}
                      aria-label={sending ? 'الوكيل يعمل' : 'إرسال'}
                      title={sending ? 'الوكيل يعمل' : 'إرسال'}
                    >
                      <ArrowUp size={20} />
                    </button>
                  </div>
                </div>
              </div>
            )}
          </section>
        )}

        {activeNav === 'projects' && (
          <section className="projects-screen">
            <div className="screen-header">
              <h1>المشروعات</h1>
              <p>اختر مشروعًا للعمل عليه، أو جهّز مشروعًا جديدًا من GitHub.</p>
            </div>
            {projectsLoading && <div className="hint">جارٍ تحميل المشروعات...</div>}
            {projectsError && <div className="hint error">{projectsError}</div>}
            {reauthRequired && (
              <a className="btn-secondary" href="/api/auth/login" style={{ textDecoration: 'none', marginTop: 8 }}>إعادة تسجيل الدخول</a>
            )}
            <div className="project-grid">
              {projects.map((p) => (
                <div key={p.id} className={`project-card ${selectedProjectId === p.id ? 'selected' : ''}`}>
                  <div className="project-card-head">
                    <span className="project-dot" style={{ background: p.color }} />
                    <strong>{p.displayName}</strong>
                  </div>
                  <p className="project-desc">
                    {p.private ? 'مستودع خاص' : 'مستودع عام'}{p.provisioned ? ' · مُجهَّز' : ''}
                  </p>
                  <div className="project-actions">
                    <button className="btn-secondary" onClick={() => pickProject(p.id)}>فتح المحادثة</button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {activeNav === 'settings' && (
          <section className="settings-screen">
            <div className="screen-header"><h1>الإعدادات</h1></div>
            <div className="settings-group">
              <h2>المظهر</h2>
              <div className="theme-options">
                <button className={`theme-btn ${themeMode === 'auto' ? 'active' : ''}`} onClick={() => setThemeMode('auto')}><Monitor size={18} /> تلقائي</button>
                <button className={`theme-btn ${themeMode === 'light' ? 'active' : ''}`} onClick={() => setThemeMode('light')}><Sun size={18} /> فاتح</button>
                <button className={`theme-btn ${themeMode === 'dark' ? 'active' : ''}`} onClick={() => setThemeMode('dark')}><Moon size={18} /> داكن</button>
              </div>
            </div>
            <div className="settings-group">
              <h2>الحساب</h2>
              <div className="engine-row">
                <span className="engine-dot" style={{ background: 'var(--success)' }} />
                <span>{user?.login ? `@${user.login}` : 'غير معروف'}</span>
              </div>
              <button className="btn-secondary" onClick={() => void handleLogout()}><LogOut size={16} /> تسجيل الخروج</button>
            </div>
            <div className="settings-group">
              <h2>حالة المحرك</h2>
              <div className="engine-row unknown">
                <span className="engine-dot" />
                <span>{engineCopy.label}</span>
              </div>
              <p style={{ fontSize: 13, color: 'var(--text-muted)', lineHeight: 1.6 }}>{engineCopy.detail}</p>
            </div>
            <div className="settings-group">
              <h2>حول</h2>
              <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>الإصدار 0.2.0 — Pilot</p>
            </div>
          </section>
        )}

        {activeNav === 'tools' && (
          <>
            <ConnectionsScreen />
            <details className="legacy-integrations">
              <summary>مركز الفحص السابق (GitHub والتوثيق)</summary>
              <IntegrationsScreen />
            </details>
          </>
        )}

        {activeNav === 'activity' && (
          <section className="placeholder-screen">
            <div className="placeholder-icon"><Activity size={28} /></div>
            <h2>سجل النشاط</h2>
            <p>قيد التخطيط للمرحلة القادمة.</p>
          </section>
        )}
      </main>
    </div>
  )
}

export default App
