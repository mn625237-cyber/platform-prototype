import { useEffect, useRef, useState } from 'react'
import './App.css'
import {
  Activity, AlertTriangle, ArrowUp, Bot, Eye, FileDiff, FolderKanban,
  LogOut, Menu, MessageSquare, Mic, Monitor, Moon, Paperclip, Play,
  Settings, Sparkles, Square, Sun, Wrench, X,
} from 'lucide-react'
import { applyResolvedTheme, useResolvedTheme, useThemeMode } from './theme'
import { parseChatMessages, type ChatMessage } from './lib/chat'
import { deriveEngineState, ENGINE_STATE_COPY } from './lib/engine-state'
import { asTaskChanges, changeHeadline, changeStatusLabel, changeTotals, type TaskChanges } from './lib/changes'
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
  const [blockedTaskId, setBlockedTaskId] = useState<string | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [messagesVersion, setMessagesVersion] = useState(0)

  const [provisioning, setProvisioning] = useState(false)
  const [provisionError, setProvisionError] = useState('')

  const textareaRef = useRef<HTMLTextAreaElement>(null)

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
    async function load() {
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
        if (!res.ok) return
        const data = await res.json()
        if (!active) return
        setMessages(parseChatMessages(data.messages))
        setTaskChanges(asTaskChanges(data.changes))
      } catch { /* ignore */ }
    }
    void load()
    return () => { active = false }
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
        if (!res.ok) {
          if (active) timeout = window.setTimeout(poll, 3000)
          return
        }
        const data = await res.json()
        if (!active) return
        setTaskStatus(data.task.status)
        if (typeof data.task.provider === 'string') setTaskProvider(data.task.provider)
        if (typeof data.task.model === 'string') setTaskModel(data.task.model)
        if (Array.isArray(data.messages)) setMessages(parseChatMessages(data.messages))
        if (terminal.has(data.task.status)) {
          setTaskChanges(asTaskChanges(data.task.changes))
          setTaskNotice(taskOutcomeNotice({ status: data.task.status, error: data.task.error ?? null }))
          setSending(false)
          setCurrentTaskId(null)
          setTaskStatus(null)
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
  }, [currentTaskId])

  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, 200) + 'px'
  }, [message])

  async function sendMessage() {
    const text = message.trim()
    if (!text || sending || !selectedProject || !isProvisioned) return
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
      const data = await res.json()
      if ((res.status === 409 || res.status === 503) && typeof data.message === 'string') {
        setChatError(data.message)
        if (typeof data.activeTaskId === 'string') setBlockedTaskId(data.activeTaskId)
        setSending(false)
        return
      }
      if (!res.ok) throw new Error(data.error || 'Send failed')
      setMessage('')
      setTaskNotice('')
      setBlockedTaskId(null)
      setCurrentTaskId(data.taskId)
      setTaskStatus(data.status)
      setTaskProvider(typeof data.provider === 'string' ? data.provider : provider)
      setTaskModel(typeof data.model === 'string' ? data.model : model)
    } catch (e) {
      setChatError(e instanceof Error ? e.message : 'Send failed')
      setSending(false)
    }
  }

  async function cancelTask(taskId: string) {
    if (cancelling) return
    setCancelling(true)
    setChatError('')
    try {
      const outcome = await requestTaskCancel(taskId)
      if (outcome.kind === 'cancelled') {
        if (currentTaskId === taskId) {
          setCurrentTaskId(null)
          setTaskStatus(null)
          setSending(false)
        }
        setBlockedTaskId(null)
        setTaskNotice('أُلغيت المهمة وتوقف الوكيل.')
        setMessagesVersion((value) => value + 1)
        return
      }
      // Still running (or the stop is not proven yet): the task keeps the project.
      setChatError(outcome.message)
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
      const data = (await res.json().catch(() => null)) as { provisioned?: boolean; error?: string } | null
      if (!res.ok || !data?.provisioned) {
        throw new Error(typeof data?.error === 'string' && data.error ? data.error : 'provision rejected')
      }
      const pr = await fetch('/api/projects')
      if (!pr.ok) {
        setProvisionError('تم إنشاء البيئة، لكن تعذّر تحديث قائمة المشروعات. أعد تحميل الصفحة للمتابعة.')
        return
      }
      const pd = await pr.json()
      const list: UIProject[] = (pd.projects || []).map(toUIProject)
      setProjects(list)
    } catch (e) {
      const message = e instanceof Error && e.message && e.message !== 'provision rejected'
        ? e.message
        : 'تعذّر تجهيز المشروع. تحقق من الاتصال ثم أعد المحاولة.'
      setProvisionError(message)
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

  const isTaskRunning = sending || Boolean(currentTaskId) || taskStatus === 'running' || taskStatus === 'queued'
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
              <div className="task-notice">{taskNotice}</div>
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
          <section className="placeholder-screen">
            <div className="placeholder-icon"><Wrench size={28} /></div>
            <h2>الأدوات والتكاملات</h2>
            <p>هذا القسم قيد التخطيط للمرحلة القادمة. المهام الأساسية متاحة الآن من شاشة المحادثة.</p>
          </section>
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
