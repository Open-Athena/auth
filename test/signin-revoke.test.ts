/**
 * An email sign-in works like a share link: the session its link or code mints names its row (`src`), the gate re-joins
 * that row on every request, and revoking it (an admin, or the person signing out) ends that session and no other.
 * Each case runs on the D1 adapter's real SQL and on the in-memory store.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { d1AuditSink, d1GrantStore, d1PendingAuthStore } from '../src/adapters/d1.js'
import { emailCodeAuth } from '../src/core/email-codes.js'
import type { EmailMessage, SendResult } from '../src/core/email.js'
import { createGate, type Gate } from '../src/core/gate.js'
import { domainPolicy } from '../src/core/policy.js'
import { authRoutes } from '../src/core/routes.js'
import { emailSub, signSession, verifySessionClaims } from '../src/core/session.js'
import type { PendingAuthStore } from '../src/core/store.js'
import { memoryPendingAuthStore } from '../src/testing/index.js'
import { testDb } from './d1-shim.js'

const SECRET = 'test-secret-0123456789abcdef'
const NOW = Date.parse('2026-12-12T00:00:00Z')
const NOW_S = NOW / 1000
const TTL_S = 30 * 24 * 3600
const USER = 'user@openathena.ai'
const ADMIN = 'boss@openathena.ai'
const SUB = emailSub(USER)
const CLEARED = '__Host-oa_auth=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0'

let db: D1Database
let sent: EmailMessage[]
let signIns: PendingAuthStore
let gate: Gate
let flow: ReturnType<typeof emailCodeAuth>

const setCookies = (res: Response): string[] => (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie()
/** `__Host-oa_auth=<value>` out of `Set-Cookie`s. */
const sessionOf = (cookies: string[]): string => cookies.find(c => c.startsWith('__Host-oa_auth='))!.split(';')[0]!
const claimsOf = (cookie: string) => verifySessionClaims(cookie.slice('__Host-oa_auth='.length), SECRET, NOW)
const page = (cookie?: string) => new Request('https://app.test/reports', cookie ? { headers: { Cookie: cookie } } : {})
/** Who a cookie is now: the address, or why it's no one. */
async function who(cookie: string, g: Gate = gate): Promise<string | null> {
  const r = await g.authenticateResult(page(cookie), NOW, { logView: false })
  return r.auth?.kind === 'sso' ? r.auth.email : r.reason
}
/** When a sign-in's row was consumed and revoked. */
async function spentAt(id: string) {
  const { consumedAt, revokedAt } = (await signIns.byId(id))!
  return { consumedAt, revokedAt }
}
/** The access log, oldest first. */
const log = async () =>
  (await db.prepare(`SELECT event, session_sub, reason FROM access_log ORDER BY id`).all<{ event: string; session_sub: string | null; reason: string | null }>()).results

const send = async (msg: EmailMessage): Promise<SendResult> => {
  sent.push(msg)
  return { ok: true }
}
const FLOW = { send, from: 'Auth <noreply@app.test>', linkFor: (token: string) => `https://app.test/auth/email/link?token=${token}` }
const POLICY = domainPolicy(['openathena.ai'], ['read'])

/** The newest message's code and link token. */
function delivered(): { code: string; token: string } {
  const text = sent.at(-1)!.text
  return { code: /\b(\d{6})\b/.exec(text)![1]!, token: /token=([\w-]+)/.exec(text)![1]! }
}
async function start(f = flow): Promise<{ id: string; binder: string }> {
  const res = await f.start({ request: new Request('https://app.test/auth/email/start', { method: 'POST', body: JSON.stringify({ email: USER }) }) })
  const { id } = (await res.json()) as { id: string }
  return { id, binder: setCookies(res).find(c => c.startsWith('__Host-oa_auth_pending='))!.split(';')[0]! }
}
const openLink = (binder: string, f = flow) =>
  f.verifyLink({ request: new Request(`https://app.test/auth/email/link?token=${delivered().token}`, { headers: { Cookie: binder } }) })
const typeCode = (id: string, f = flow) =>
  f.verifyCode({ request: new Request('https://app.test/auth/email/code', { method: 'POST', body: JSON.stringify({ id, code: delivered().code }) }) })

/** Sign in by tapping the link in the browser that asked: the sign-in's id, and the session cookie. */
async function byLink(f = flow): Promise<{ id: string; cookie: string }> {
  const { id, binder } = await start(f)
  return { id, cookie: sessionOf(setCookies(await openLink(binder, f))) }
}
/** Sign in by typing the code. */
async function byCode(f = flow): Promise<{ id: string; cookie: string }> {
  const { id } = await start(f)
  return { id, cookie: sessionOf(setCookies(await typeCode(id, f))) }
}

describe.each([
  ['D1', () => d1PendingAuthStore(db)],
  ['memory', () => memoryPendingAuthStore()],
])('email sign-ins as rows (%s)', (_, makeStore) => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    db = testDb()
    sent = []
    signIns = makeStore()
    gate = createGate({ store: d1GrantStore(db), secret: SECRET, policy: POLICY, adminEmails: [ADMIN], audit: d1AuditSink(db), emailSignIns: signIns })
    // No `store`: the gate's `emailSignIns`.
    flow = emailCodeAuth({ gate, ...FLOW })
  })

  it('a link or code session names its sign-in; revoking one ends that session, and no other', async () => {
    const link = await byLink()
    const code = await byCode()
    expect(await claimsOf(link.cookie)).toEqual({ sub: SUB, iat: NOW_S, exp: NOW_S + TTL_S, src: link.id })
    expect(await claimsOf(code.cookie)).toEqual({ sub: SUB, iat: NOW_S, exp: NOW_S + TTL_S, src: code.id })
    expect([await who(link.cookie), await who(code.cookie)]).toEqual([USER, USER])

    expect(await gate.revokeSignIn(link.id, NOW)).toBe(true)
    expect([await who(link.cookie), await who(code.cookie)]).toEqual(['invalid', USER])
    // Once, and only a sign-in that exists.
    expect(await gate.revokeSignIn(link.id, NOW)).toBe(false)
    expect(await gate.revokeSignIn('nope', NOW)).toBe(false)
    expect(await log()).toEqual([
      { event: 'signin', session_sub: SUB, reason: `link:${link.id}` },
      { event: 'signin', session_sub: SUB, reason: `code:${code.id}` },
      { event: 'revoke', session_sub: SUB, reason: `signin:${link.id}` },
      { event: 'deny', session_sub: SUB, reason: 'revoked' },
    ])
  })

  it("tells a revoked session's browser to sign in again, and drops its cookie", async () => {
    const { id, cookie } = await byLink()
    await gate.revokeSignIn(id, NOW)
    const res = await gate.unauthenticated(page(cookie))
    expect({ status: res.status, body: await res.json(), cookies: setCookies(res), clear: res.headers.get('clear-site-data') }).toEqual({
      status: 401,
      body: { error: 'unauthenticated', reason: 'invalid' },
      cookies: [CLEARED],
      clear: '"cache"',
    })
  })

  it('revoking a sign-in whose link is still unused spends the link and the code', async () => {
    const { id, binder } = await start()
    expect(await gate.revokeSignIn(id, NOW)).toBe(true)
    const link = await openLink(binder)
    expect({ status: link.status, h1: /<h1>(.*?)<\/h1>/.exec(await link.text())![1], session: setCookies(link).filter(c => c.startsWith('__Host-oa_auth=')) }).toEqual({
      status: 200,
      h1: 'This sign-in link has expired or was already used',
      session: [],
    })
    const code = await typeCode(id)
    expect({ status: code.status, body: await code.json() }).toEqual({ status: 400, body: { ok: false } })
    expect(await spentAt(id)).toEqual({ consumedAt: NOW_S, revokedAt: NOW_S })
  })

  it('signing out revokes the sign-in, so a copy of the cookie is signed out too', async () => {
    const { id, cookie } = await byCode()
    expect(await gate.signOutCookies(page(cookie), null, NOW)).toEqual([CLEARED])
    expect(await who(cookie)).toBe('invalid')
    expect(await spentAt(id)).toEqual({ consumedAt: NOW_S, revokedAt: NOW_S })
  })

  it('a session naming no sign-in (SSO, or minted before this) works as before', async () => {
    const sso = sessionOf((await gate.signIn(USER, page(), NOW))!.cookies)
    expect(await claimsOf(sso)).toEqual({ sub: SUB, iat: NOW_S, exp: NOW_S + TTL_S })
    const before = `__Host-oa_auth=${await signSession(SUB, SECRET, NOW)}`
    expect([await who(sso), await who(before)]).toEqual([USER, USER])
    // Signing out of one has nothing to revoke.
    expect(await gate.signOutCookies(page(sso), null, NOW)).toEqual([CLEARED])
  })

  it("refuses a session naming another address's sign-in, or one that's gone", async () => {
    const { id } = await byLink()
    const other = `__Host-oa_auth=${await signSession(emailSub('other@openathena.ai'), SECRET, NOW, TTL_S, { src: id })}`
    const gone = `__Host-oa_auth=${await signSession(SUB, SECRET, NOW, TTL_S, { src: 'gone' })}`
    expect([await who(other), await who(gone)]).toEqual(['invalid', 'invalid'])
    expect((await log()).slice(1)).toEqual([
      { event: 'deny', session_sub: 'e:other@openathena.ai', reason: 'invalid' },
      { event: 'deny', session_sub: SUB, reason: 'invalid' },
    ])
  })

  it('an admin revokes a sign-in over `POST <base>/signins/:id/revoke`', async () => {
    const handle = authRoutes(gate)
    const { id, cookie } = await byLink()
    const admin = sessionOf((await gate.signIn(ADMIN, page(), NOW))!.cookies)
    const revoke = async (as?: string) => {
      const res = (await handle(new Request(`https://app.test/api/auth/signins/${id}/revoke`, { method: 'POST', headers: as ? { Cookie: as } : {} })))!
      return { status: res.status, body: await res.json() }
    }
    expect(await revoke()).toEqual({ status: 401, body: { error: 'unauthenticated', reason: null } })
    expect(await revoke(cookie)).toEqual({ status: 403, body: { error: 'forbidden' } })
    expect(await revoke(admin)).toEqual({ status: 200, body: { ok: true } })
    expect(await revoke(admin)).toEqual({ status: 200, body: { ok: false } })
    expect(await who(cookie)).toBe('invalid')
  })

  it('an admin confined to their own links gets a 404: a sign-in is no link', async () => {
    const handle = authRoutes(gate, { scopeToCreator: a => (a.kind === 'sso' ? a.email : undefined) })
    const { id, cookie } = await byLink()
    const admin = sessionOf((await gate.signIn(ADMIN, page(), NOW))!.cookies)
    const res = (await handle(new Request(`https://app.test/api/auth/signins/${id}/revoke`, { method: 'POST', headers: { Cookie: admin } })))!
    expect({ status: res.status, body: await res.json() }).toEqual({ status: 404, body: { error: 'not found' } })
    expect(await who(cookie)).toBe(USER)
  })
})

describe('a gate without `emailSignIns`', () => {
  let plain: Gate
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    db = testDb()
    sent = []
    plain = createGate({ store: d1GrantStore(db), secret: SECRET, policy: POLICY, adminEmails: [ADMIN] })
  })

  it('mints sessions naming no sign-in, as before, and refuses one that names one', async () => {
    const own = await byCode(emailCodeAuth({ gate: plain, store: d1PendingAuthStore(db), ...FLOW }))
    expect(await claimsOf(own.cookie)).toEqual({ sub: SUB, iat: NOW_S, exp: NOW_S + TTL_S })
    // A session minted by a gate that keeps sign-ins (same secret, same cookie) can't be checked here, so isn't honored.
    const keeper = createGate({ store: d1GrantStore(db), secret: SECRET, policy: POLICY, emailSignIns: d1PendingAuthStore(db) })
    const named = await byLink(emailCodeAuth({ gate: keeper, ...FLOW }))
    expect([await who(own.cookie, plain), await who(named.cookie, plain), await who(named.cookie, keeper)]).toEqual([USER, 'invalid', USER])
  })

  it('has no sign-ins to revoke, and `emailCodeAuth` needs a store of its own', async () => {
    await expect(plain.revokeSignIn('x', NOW)).rejects.toThrow(new Error('revokeSignIn: the gate has no `emailSignIns` store'))
    expect(() => emailCodeAuth({ gate: plain, ...FLOW })).toThrow(new TypeError('emailCodeAuth: no `store`, and the gate has no `emailSignIns`'))
    const admin = sessionOf((await plain.signIn(ADMIN, page(), NOW))!.cookies)
    const res = (await authRoutes(plain)(new Request('https://app.test/api/auth/signins/x/revoke', { method: 'POST', headers: { Cookie: admin } })))!
    expect({ status: res.status, body: await res.json() }).toEqual({ status: 501, body: { error: 'email sign-ins not kept' } })
  })
})
