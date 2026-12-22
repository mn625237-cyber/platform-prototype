import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  buildLogoutCookie,
  buildSessionCookie,
  reauthRequired,
  signSession,
  verifySession,
} from '../api/_lib/auth.ts'
import { isGitHubAuthError } from '../api/_lib/github.ts'

const VALID_TOKEN = 'gho_test_fixture_token'

process.env.SESSION_SECRET = 'test-fixture-session-secret-0123456789abcdef'

function cookieShape(raw: string): { name: string; value: string; attrs: string[]; maxAge: string | null } {
  const [pair, ...rest] = raw.split(';').map((part) => part.trim())
  const eq = pair.indexOf('=')
  const parts = rest.filter(Boolean)
  const maxAge = parts.find((part) => part.toLowerCase().startsWith('max-age=')) || null
  return {
    name: pair.slice(0, eq),
    value: pair.slice(eq + 1),
    attrs: parts.filter((part) => part !== maxAge).sort(),
    maxAge,
  }
}

test('أخطاء GitHub بـ401 تُكتشف كحاجة لإعادة الدخول', () => {
  assert.equal(isGitHubAuthError({ status: 401 }), true)
  assert.equal(isGitHubAuthError(Object.assign(new Error('bad token'), { status: 401 })), true)
})

test('أخطاء 403 و404 و429 و500 لا تُعامل على أنها reauth', () => {
  for (const status of [400, 403, 404, 422, 429, 500, 502]) {
    assert.equal(isGitHubAuthError({ status }), false, `status ${status}`)
    assert.equal(isGitHubAuthError(Object.assign(new Error('http'), { status })), false, `status ${status}`)
  }
})

test('أخطاء الشبكة والأخطاء العادية لا تُعامل على أنها reauth', () => {
  assert.equal(isGitHubAuthError(new Error('fetch failed')), false)
  assert.equal(isGitHubAuthError({ code: 'ENOTFOUND' }), false)
  assert.equal(isGitHubAuthError(null), false)
  assert.equal(isGitHubAuthError(undefined), false)
  assert.equal(isGitHubAuthError('401'), false)
  assert.equal(isGitHubAuthError(401), false)
})

test('جلسة صحيحة تُقرأ كما كُتبت', async () => {
  const jwt = await signSession({ sub: 42, login: 'octocat', gh_token: VALID_TOKEN })
  const session = await verifySession(jwt)
  assert.equal(session?.sub, 42)
  assert.equal(session?.login, 'octocat')
  assert.equal(session?.gh_token, VALID_TOKEN)
})

test('التوكن الفارغ أو المسافات يُرفض', async () => {
  for (const token of ['', ' ', '   \t\n ']) {
    const jwt = await signSession({ sub: 7, login: 'octocat', gh_token: token })
    assert.equal(await verifySession(jwt), null, `token ${JSON.stringify(token)}`)
  }
})

test('جلسة معدّلة أو موقّعة بسر مختلف تُرفض', async () => {
  const jwt = await signSession({ sub: 1, login: 'octocat', gh_token: VALID_TOKEN })
  assert.equal(await verifySession(`${jwt.slice(0, -3)}abc`), null)

  const previous = process.env.SESSION_SECRET
  process.env.SESSION_SECRET = 'another-fixture-session-secret-0123456789abcdef'
  try {
    assert.equal(await verifySession(jwt), null)
  } finally {
    process.env.SESSION_SECRET = previous
  }
})

test('مسح الجلسة يستخدم نفس اسم الكوكي ونفس الخصائص', () => {
  const session = cookieShape(buildSessionCookie('jwt-value'))
  const cleared = cookieShape(buildLogoutCookie())

  assert.equal(session.name, SESSION_COOKIE)
  assert.equal(cleared.name, SESSION_COOKIE)
  assert.deepEqual(cleared.attrs, session.attrs)
  assert.equal(session.maxAge, `Max-Age=${SESSION_TTL_SECONDS}`)
  assert.equal(cleared.maxAge, 'Max-Age=0')
  assert.equal(session.value, 'jwt-value')
  assert.equal(cleared.value, '')
})

test('كوكي الجلسة يحمل Max-Age الكامل وكوكي المسح يحمل صفرًا', () => {
  assert.match(buildSessionCookie('jwt-value'), new RegExp(`Max-Age=${SESSION_TTL_SECONDS}`))
  assert.match(buildLogoutCookie(), /Max-Age=0/)
  assert.match(buildLogoutCookie(), /HttpOnly/)
  assert.match(buildLogoutCookie(), /Secure/)
  assert.match(buildLogoutCookie(), /SameSite=Lax/)
  assert.match(buildLogoutCookie(), /Path=\//)
})

test('استجابة reauth تعيد 401 ورمزًا واضحًا وتبطل الجلسة', async () => {
  const res = reauthRequired()

  assert.equal(res.status, 401)
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.equal(res.headers.get('set-cookie'), buildLogoutCookie())
  assert.deepEqual(await res.json(), { error: 'reauth_required' })
})
