import { useEffect, useRef, useState } from 'react'
import './App.css'
import {
  Activity, AlertTriangle, ArrowUp, Bot, FolderKanban,
  LogOut, Menu, MessageSquare, Mic, Monitor, Moon, Paperclip,
  Settings, Sparkles, Sun, Wrench, X,
} from 'lucide-react'
import { applyResolvedTheme, useResolvedTheme, useThemeMode } from './theme'

type ChatMessage = { id: string; role: string; text: string }

function parseChatMessages(value: unknown): ChatMessage[] {
  if (!Array.isArray(value)) return []
  return value.map((item: unknown, index): ChatMessage => {
    const record = typeof item === 'object' && item !== null ? (item as Record<string, unknown>) : {}
    const infoValue = record.info
    const info = typeof infoValue === 'object' && infoValue !== null ? (infoValue as Record<string, unknown>) : record
    const role = record.type === 'text' && typeof record.text === 'string'
      ? 'user'
      : String(info.role ?? record.role ?? record.type ?? '')
    const id = String(info.id ?? record.id ?? index)
    let text = typeof record.text === 'string' ? record.text : ''
    if (!text) {
      const content = Array.isArray(record.content) ? record.content : Array.isArray(record.parts) ? record.parts : []
      text = content
        .map((part: unknown) => {
          if (typeof part !== 'object' || part === null) return ''
          const entry = part as Record<string, unknown>
          return entry.type === 'text' && typeof entry.text === 'string' ? entry.text : ''
        })
        .filter(Boolean)
        .join('\n')
    }
    return { id, role, text }
  }).filter((item) => item.text.trim() && ['user', 'assistant'].includes(item.role))
}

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
type EngineStatus = 'checking' | 'connected' | 'disconnected'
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

  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [message, setMessage] = useState('')
  const [sending, setSending] = useState(false)
  const [chatError, setChatError] = useState('')

  const [currentTaskId, setCurrentTaskId] = useState<string | null>(null)
  const [taskStatus, setTaskStatus] = useState<string | null>(null)

  const [provisioning, setProvisioning] = useState(false)
  const [provisionError, setProvisionError] = useState('')

  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const selectedProject = selectedProjectId
    ? projects.find((p) => p.id === selectedProjectId) || null
    : null
  const isProvisioned = Boolean(selectedProject?.provisioned)

  const sessionStatus: 'loading' | 'found' | 'unconfigured' =
    projectsLoading && !selectedProject ? 'loading'
    : !selectedProject ? 'unconfigured'
    : !isProvisioned ? 'unconfigured'
    : 'found'

  const engineStatus: EngineStatus =
    authStatus !== 'authenticated' ? 'disconnected'
    : !selectedProject ? 'disconnected'
    : !isProvisioned ? 'disconnected'
    : 'connected'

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
    let active = true
    async function load() {
      setProjectsLoading(true)
      try {
        const res = await fetch('/api/projects')
        if (!res.ok) throw new Error('Failed to load projects')
        const data = await res.json()
        if (!active) return
        const list: UIProject[] = (data.projects || []).map(toUIProject)
        setProjects(list)
        setProjectsError('')
      } catch (e) {
        if (active) setProjectsError(e instanceof Error ? e.message : 'load failed')
      } finally {
        if (active) setProjectsLoading(false)
      }
    }
    void load()
    const timer = window.setInterval(load, 60000)
    return () => { active = false; window.clearInterval(timer) }
  }, [authStatus])

  useEffect(() => {
    let active = true
    async function load() {
      if (!selectedProjectId || sessionStatus !== 'found') {
        if (active) setMessages([])
        return
      }
      try {
        const res = await fetch(`/api/projects/${encodeURIComponent(selectedProjectId)}/messages`)
        if (!res.ok) return
        const data = await res.json()
        if (!active) return
        setMessages(parseChatMessages(data.messages))
      } catch { /* ignore */ }
    }
    void load()
    return () => { active = false }
  }, [selectedProjectId, sessionStatus])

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
        if (Array.isArray(data.messages)) setMessages(parseChatMessages(data.messages))
        if (terminal.has(data.task.status)) {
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
    setSending(true)
    setChatError('')

    const idempotencyKey = (typeof crypto !== 'undefined' && 'randomUUID' in crypto)
      ? crypto.randomUUID()
      : `k-${Date.now()}-${Math.random().toString(36).slice(2)}`

    try {
      const res = await fetch('/api/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: selectedProject.id, prompt: text, idempotencyKey }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Send failed')
      setMessage('')
      setCurrentTaskId(data.taskId)
      setTaskStatus(data.status)
    } catch (e) {
      setChatError(e instanceof Error ? e.message : 'Send failed')
      setSending(false)
    }
  }

  async function handleProvision() {
    if (provisioning || !selectedProject) return
    setProvisioning(true)
    setProvisionError('')
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(selectedProject.id)}/provision`, { method: 'POST' })
      const data = await res.json()
      if (!res.ok || !data.provisioned) throw new Error(data.error || 'Provision failed')
      const pr = await fetch('/api/projects')
      if (pr.ok) {
        const pd = await pr.json()
        const list: UIProject[] = (pd.projects || []).map(toUIProject)
        setProjects(list)
      }
    } catch (e) {
      setProvisionError(e instanceof Error ? e.message : 'Provision failed')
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
          <div className={`engine-chip ${engineStatus}`}>
            <span className="engine-dot" />
            <span>{engineStatus === 'connected' ? 'OpenCode متصل' : engineStatus === 'disconnected' ? 'المحرك غير متصل' : 'جارٍ الفحص'}</span>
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
          <div className={`engine-indicator ${engineStatus}`} title={engineStatus === 'connected' ? 'متصل' : 'غير متصل'}><span className="engine-dot" /></div>
        </header>

        {activeNav === 'chat' && (
          <section className="chat-screen">
            {!selectedProject && !projectsLoading && (
              <div className="empty-hero">
                <div className="hero-icon"><Sparkles size={26} /></div>
                <h2>اختر مشروعًا</h2>
                <p>اختر مشروعًا من القائمة الجانبية للبدء.</p>
              </div>
            )}

            {selectedProject && sessionStatus === 'unconfigured' && (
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

            {selectedProject && sessionStatus === 'found' && messages.length === 0 && !isTaskRunning && (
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

            {chatError && (
              <div className="chat-error"><AlertTriangle size={16} /><span>{chatError}</span></div>
            )}

            {selectedProject && sessionStatus === 'found' && (
              <div className="composer-wrap">
                <div className="composer">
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
              <div className={`engine-row ${engineStatus}`}>
                <span className="engine-dot" />
                <span>{engineStatus === 'connected' ? 'OpenCode متصل' : engineStatus === 'disconnected' ? 'غير متصل' : 'جارٍ الفحص'}</span>
              </div>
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
