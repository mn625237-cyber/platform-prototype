import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const app = express()
const HOST = '127.0.0.1'
const PORT = 4174
const OPENCODE_URL = 'http://127.0.0.1:49374'

app.disable('x-powered-by')
app.use(express.json({ limit: '100kb' }))

function getOpenCodePassword() {
  const file = path.join(os.homedir(), '.config/opencode/service.json')
  const stat = fs.statSync(file)

  if ((stat.mode & 0o077) !== 0) {
    throw new Error('Unsafe OpenCode config permissions')
  }

  const config = JSON.parse(fs.readFileSync(file, 'utf8'))

  if (typeof config.password !== 'string' || !config.password) {
    throw new Error('OpenCode password is unavailable')
  }

  return config.password
}

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'platform-backend',
  })
})

app.get('/api/opencode/info', async (_req, res) => {
  try {
    const password = getOpenCodePassword()
    const authorization = Buffer
      .from(`opencode:${password}`)
      .toString('base64')

    const response = await fetch(`${OPENCODE_URL}/api/info`, {
      headers: {
        Authorization: `Basic ${authorization}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(10000),
    })

    if (!response.ok) {
      return res.status(502).json({
        error: 'OpenCode returned an unsuccessful response',
        upstreamStatus: response.status,
      })
    }

    const info = await response.json()

    res.json({
      connected: true,
      version: info.version,
      capabilities: info.capabilities,
    })
  } catch {
    res.status(502).json({
      connected: false,
      error: 'Could not connect to OpenCode',
    })
  }
})


app.get('/api/github/repos', async (_req, res) => {
  try {
    const { stdout } = await execFileAsync(
      'gh',
      [
        'api',
        '--paginate',
        '--slurp',
        '/user/repos?affiliation=owner&sort=updated&per_page=30',
      ],
      {
        timeout: 30000,
        maxBuffer: 2 * 1024 * 1024,
      }
    )

    const pages = JSON.parse(stdout)
    const repos = pages.flat().map((repo) => ({
      id: repo.id,
      name: repo.name,
      fullName: repo.full_name,
      owner: repo.owner.login,
      private: repo.private,
      visibility: repo.visibility,
      archived: repo.archived,
      defaultBranch: repo.default_branch,
      url: repo.html_url,
      cloneUrl: repo.clone_url,
      updatedAt: repo.updated_at,
    }))

    res.json({
      connected: true,
      count: repos.length,
      repositories: repos,
    })
  } catch {
    res.status(502).json({
      connected: false,
      error: 'تعذر جلب مستودعات GitHub. تحقق من الاتصال وتسجيل الدخول.',
    })
  }
})

app.listen(PORT, HOST, () => {
  console.log(`Platform backend listening on http://${HOST}:${PORT}`)
})
