import { useEffect, useState } from 'react'
import {
  Bot,
  FolderKanban,
  Wrench,
  Settings,
  Plus,
  Search,
  Menu,
  PanelRightClose,
  MessageSquare,
  GitBranch,
  Activity,
  Sparkles,
  ArrowUp,
  Paperclip,
  Mic,
  ChevronDown,
  CircleDot,
  Clock3,
  ShieldCheck,
} from 'lucide-react'
import './App.css'

interface GitHubRepository {
  id: number
  name: string
  fullName: string
  owner: string
  private: boolean
  visibility: 'public' | 'private'
  archived: boolean
  defaultBranch: string
  url: string
  cloneUrl: string
  updatedAt: string
}

type WorkspaceStatus =
  | 'not_configured'
  | 'provisioning'
  | 'ready'
  | 'stopped'
  | 'error'

type Project = {
  id: string
  name: string
  displayName: string
  description: string
  color: string
  repository: {
    provider: 'github' | 'none'
    id?: number
    fullName?: string
    owner?: string
    visibility?: 'public' | 'private'
    archived?: boolean
    defaultBranch?: string
    url?: string
    cloneUrl?: string
    updatedAt?: string
  }
  workspace: {
    provider: 'unconfigured'
    status: WorkspaceStatus
    workspaceId?: string
    region?: string
  }
}

const localProject: Project = {
  id: 'platform-prototype',
  name: 'منصة التطوير',
  displayName: 'منصة التطوير',
  description: 'مشروع المنصة',
  color: '#a78bfa',
  repository: {
    provider: 'none',
  },
  workspace: {
    provider: 'unconfigured',
    status: 'not_configured',
  },
}

function App() {
  const [activeNav, setActiveNav] = useState('المحادثة')
  const [selectedProject, setSelectedProject] = useState('منصة التطوير')
  const [message, setMessage] = useState('')
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [projects, setProjects] = useState<Project[]>([localProject])
  const [projectsLoading, setProjectsLoading] = useState(true)
  const [projectsError, setProjectsError] = useState('')
  const [engineStatus, setEngineStatus] = useState<'checking' | 'connected' | 'disconnected'>('checking')
  const [engineVersion, setEngineVersion] = useState('')

  useEffect(() => {
    let active = true

    async function checkConnection() {
      try {
        const response = await fetch('/api/opencode/info')
        if (!response.ok) throw new Error('Connection failed')

        const data = await response.json()
        if (!active) return

        if (data.connected === true) {
          setEngineStatus('connected')
          setEngineVersion(data.version || '')
        } else {
          setEngineStatus('disconnected')
          setEngineVersion('')
        }
      } catch {
        if (!active) return
        setEngineStatus('disconnected')
        setEngineVersion('')
      }
    }

    void checkConnection()
    const timer = window.setInterval(checkConnection, 15000)

    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    let active = true

    async function loadGitHubProjects() {
      try {
        const response = await fetch('/api/github/repos')
        if (!response.ok) throw new Error('GitHub request failed')

        const data = await response.json()

        if (data.connected !== true || !Array.isArray(data.repositories)) {
          throw new Error('Invalid GitHub response')
        }

        const colors = ['#3b82f6', '#22c55e', '#f59e0b', '#a78bfa', '#06b6d4']

        const repositories: Project[] = data.repositories.map(
          (repo: GitHubRepository, index: number) => ({
            id: `github-${repo.id}`,
            name: repo.name,
            displayName: repo.name.replace(/-/g, ' '),
            description: repo.private ? 'مستودع خاص' : 'مستودع عام',
            color: colors[index % colors.length],
            repository: {
              provider: 'github',
              id: repo.id,
              fullName: repo.fullName,
              owner: repo.owner,
              visibility: repo.visibility,
              archived: repo.archived,
              defaultBranch: repo.defaultBranch,
              url: repo.url,
              cloneUrl: repo.cloneUrl,
              updatedAt: repo.updatedAt,
            },
            workspace: {
              provider: 'unconfigured',
              status: 'not_configured',
            },
          })
        )

        if (!active) return

        setProjects([...repositories, localProject])
        setProjectsError('')
      } catch {
        if (!active) return

        setProjects([localProject])
        setProjectsError('تعذر تحميل مستودعات GitHub')
      } finally {
        if (active) setProjectsLoading(false)
      }
    }

    void loadGitHubProjects()
    const timer = window.setInterval(loadGitHubProjects, 60000)

    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [])

  const navigation = [
    { label: 'المحادثة', icon: MessageSquare },
    { label: 'المشروعات', icon: FolderKanban },
    { label: 'الأدوات والتكاملات', icon: Wrench },
    { label: 'سجل النشاط', icon: Activity },
  ]

  return (
    <div className="app-shell" dir="rtl">
      <aside className={`sidebar ${sidebarOpen ? '' : 'sidebar-hidden'}`}>
        <div className="brand">
          <div className="brand-icon">
            <Bot size={23} />
          </div>
          <div className="brand-copy">
            <strong>منصتي</strong>
            <span>بيئة التطوير الذكية</span>
          </div>
          <button
            className="icon-button sidebar-toggle"
            onClick={() => setSidebarOpen(false)}
            aria-label="إخفاء القائمة"
          >
            <PanelRightClose size={19} />
          </button>
        </div>

        <button className="new-chat" onClick={() => setActiveNav('المحادثة')}>
          <Plus size={19} />
          <span>محادثة جديدة</span>
        </button>

        <div className="sidebar-section">
          <span className="section-label">مساحة العمل</span>
          <nav>
            {navigation.map(({ label, icon: Icon }) => (
              <button
                key={label}
                className={`nav-item ${activeNav === label ? 'active' : ''}`}
                onClick={() => setActiveNav(label)}
              >
                <Icon size={19} />
                <span>{label}</span>
              </button>
            ))}
          </nav>
        </div>

        <div className="sidebar-section projects-section">
          <div className="section-heading">
            <span className="section-label">مشروعاتك</span>
            <button className="mini-icon" aria-label="إضافة مشروع">
              <Plus size={17} />
            </button>
          </div>
          <div className="project-list">
            {projectsLoading && (
              <div style={{ color: 'var(--muted)', fontSize: 10, padding: '6px 9px' }}>
                جارٍ تحميل المشروعات...
              </div>
            )}
            {projectsError && (
              <div style={{ color: '#f59e0b', fontSize: 10, padding: '6px 9px' }}>
                {projectsError}
              </div>
            )}
            {projects.map((project) => (
              <button
                key={project.name}
                className={`project-item ${selectedProject === project.name ? 'selected' : ''}`}
                onClick={() => {
                  setSelectedProject(project.name)
                  setActiveNav('المحادثة')
                }}
              >
                <span className="project-dot" style={{ background: project.color }} />
                <span className="project-text">
                  <strong>{project.displayName}</strong>
                  <small>{project.description}</small>
                  <small className="workspace-status">
                    {project.workspace.status === 'ready'
                      ? 'البيئة السحابية جاهزة'
                      : project.workspace.status === 'provisioning'
                        ? 'جارٍ تجهيز البيئة السحابية'
                        : project.workspace.status === 'stopped'
                          ? 'البيئة السحابية متوقفة'
                          : project.workspace.status === 'error'
                            ? 'مشكلة في البيئة السحابية'
                            : 'البيئة السحابية غير مجهزة'}
                  </small>
                </span>
              </button>
            ))}
          </div>
        </div>

        <div className="sidebar-bottom">
          <div className="connection-status">
            <span
              className="status-indicator"
              style={{
                backgroundColor: engineStatus === 'connected'
                  ? '#22c55e'
                  : engineStatus === 'disconnected'
                    ? '#ef4444'
                    : '#f59e0b',
              }}
            />
            <span>
              {engineStatus === 'connected'
                ? 'OpenCode متصل'
                : engineStatus === 'disconnected'
                  ? 'OpenCode غير متصل'
                  : 'جارٍ فحص الاتصال'}
            </span>
          </div>
          <button
            className={`nav-item ${activeNav === 'الإعدادات' ? 'active' : ''}`}
            onClick={() => setActiveNav('الإعدادات')}
          >
            <Settings size={19} />
            <span>الإعدادات</span>
          </button>
          <div className="profile">
            <div className="profile-avatar">م</div>
            <div className="profile-copy">
              <strong>مساحة العمل الخاصة</strong>
              <small>الإصدار التجريبي</small>
            </div>
            <ChevronDown size={17} />
          </div>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div className="topbar-right">
            {!sidebarOpen && (
              <button
                className="icon-button"
                onClick={() => setSidebarOpen(true)}
                aria-label="إظهار القائمة"
              >
                <Menu size={20} />
              </button>
            )}
            <div className="breadcrumb">
              <span>{activeNav}</span>
              <span className="breadcrumb-separator">/</span>
              <strong>{selectedProject}</strong>
            </div>
          </div>
          <div className="topbar-left">
            <span className="engine-label">
              <span
              className="status-indicator"
              style={{
                backgroundColor: engineStatus === 'connected'
                  ? '#22c55e'
                  : engineStatus === 'disconnected'
                    ? '#ef4444'
                    : '#f59e0b',
              }}
            />
            {engineStatus === 'connected'
              ? 'محرك الوكيل · OpenCode ' + engineVersion
              : engineStatus === 'disconnected'
                ? 'محرك الوكيل غير متصل'
                : 'جارٍ فحص محرك الوكيل'}
            </span>
            <button className="icon-button" aria-label="البحث">
              <Search size={19} />
            </button>
          </div>
        </header>

        {activeNav === 'المحادثة' ? (
          <section className="chat-page">
            <div className="welcome-content">
              <div className="welcome-icon">
                <Sparkles size={27} />
              </div>
              <span className="eyebrow">مساحة عملك الذكية</span>
              <h1>ماذا تريد أن نبني اليوم؟</h1>
              <p className="welcome-description">
                اشرح فكرتك بالعربية، وسنساعدك على تخطيط المشروع واختيار
                التقنيات المناسبة قبل البدء في التنفيذ.
              </p>

              <div className="capability-grid">
                <div className="capability-card">
                  <div className="capability-icon blue">
                    <FolderKanban size={20} />
                  </div>
                  <strong>إدارة المشروعات</strong>
                  <span>ملفاتك وجلساتك وتغييراتك في مكان واحد</span>
                </div>
                <div className="capability-card">
                  <div className="capability-icon purple">
                    <Wrench size={20} />
                  </div>
                  <strong>الأدوات والتكاملات</strong>
                  <span>توسيع قدرات الوكيل حسب احتياجات المشروع</span>
                </div>
                <div className="capability-card">
                  <div className="capability-icon green">
                    <GitBranch size={20} />
                  </div>
                  <strong>تطوير آمن</strong>
                  <span>فروع واختبارات ومراجعة قبل الدمج</span>
                </div>
                <div className="capability-card">
                  <div className="capability-icon orange">
                    <ShieldCheck size={20} />
                  </div>
                  <strong>تحكم في الموافقات</strong>
                  <span>أنت من يقرر الإجراءات الحساسة والتكاليف</span>
                </div>
              </div>

              <div className="quick-prompts">
                <span className="section-label">أمثلة يمكنك البدء بها</span>
                <button onClick={() => setMessage('أريد إنشاء تطبيق Android جديد. ساعدني في اختيار التقنيات المناسبة.')}>
                  <Plus size={16} />
                  إنشاء تطبيق Android
                </button>
                <button onClick={() => setMessage('افحص بنية أحد مشروعاتي واقترح تحسينات.')}>
                  <Activity size={16} />
                  فحص مشروع موجود
                </button>
                <button onClick={() => setMessage('أريد ربط المشروع بخدمات GitHub وأدوات الاختبار.')}>
                  <GitBranch size={16} />
                  إعداد أدوات التطوير
                </button>
              </div>
            </div>

            <div className="composer-wrap">
              <div className="composer">
                <textarea
                  value={message}
                  onChange={(event) => setMessage(event.target.value)}
                  placeholder="اكتب ما تريد تنفيذه أو اسأل عن فكرة..."
                  rows={2}
                  aria-label="رسالتك"
                />
                <div className="composer-footer">
                  <div className="composer-tools">
                    <button className="icon-button" aria-label="إرفاق ملف">
                      <Paperclip size={19} />
                    </button>
                    <button className="icon-button" aria-label="الإدخال الصوتي">
                      <Mic size={19} />
                    </button>
                    <span className="composer-hint">الإرسال والتنفيذ سيُفعّلان بعد ربط المحرك</span>
                  </div>
                  <button
                    className="send-button"
                    disabled={!message.trim()}
                    aria-label="إرسال"
                    title="سيُفعّل بعد ربط المحرك"
                  >
                    <ArrowUp size={20} />
                  </button>
                </div>
              </div>
              <p className="disclaimer">
                لن يبدأ أي تنفيذ أو إجراء خارجي دون موافقتك المطلوبة.
              </p>
            </div>
          </section>
        ) : (
          <section className="placeholder-page">
            <div className="placeholder-icon">
              {activeNav === 'المشروعات' ? <FolderKanban size={28} /> :
                activeNav === 'الأدوات والتكاملات' ? <Wrench size={28} /> :
                  activeNav === 'سجل النشاط' ? <Clock3 size={28} /> : <Settings size={28} />}
            </div>
            <h2>{activeNav}</h2>
            <p>هذا القسم جزء من خطة المنصة، وسيتم بناؤه وربطه بالمحرك في المراحل التالية.</p>
            <button className="back-to-chat" onClick={() => setActiveNav('المحادثة')}>
              العودة إلى المحادثة
            </button>
          </section>
        )}

        <footer className="main-footer">
          <CircleDot size={13} />
          <span>نموذج أولي محلي — لم يتم ربط خدمات خارجية بعد</span>
        </footer>
      </main>
    </div>
  )
}

export default App
