/**
 * Retained mode keeps email sign-ins revocable, as the single-session cookie does: a login from a link or code names
 * its sign-in (`retained_sessions.src`), re-joined on every request, so revoking the sign-in ends that login and no
 * other in the browser; signing out of a login, removing it, or signing out of all revokes the sign-ins they name. Over
 * the real D1 schema.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { d1AuditSink, d1GrantStore, d1PendingAuthStore } from '../src/adapters/d1.js'
import { d1RetainedStore } from '../src/adapters/d1-retained.js'
import { emailCodeAuth } from '../src/core/email-codes.js'
import type { EmailMessage, SendResult } from '../src/core/email.js'
import { createGate, type Gate } from '../src/core/gate.js'
import { domainPolicy } from '../src/core/policy.js'
import type { RetainedLimits } from '../src/core/retained-store.js'
import { SELECTION_CONTEXT_HEADER } from '../src/core/selection-context.js'
import { emailSub, signSession } from '../src/core/session.js'
import type { PendingAuthStore } from '../src/core/store.js'
import { testDbRaw } from './d1-shim.js'

const SECRET = 'test-secret-0123456789abcdef'
const NOW = Date.parse('2026-12-20T00:00:00Z')
const NOW_S = NOW / 1000
const TTL_S = 30 * 24 * 3600
const ANN = 'ann@openathena.ai'
const BOB = 'bob@openathena.ai'
const ADMIN = 'boss@openathena.ai'
const LIMITS: RetainedLimits = {
  sessions: 4, pending: 2, gateBrowserSets: 50, gatePending: 50,
  browserTtlS: 30 * 86400, pendingTtlS: 600, retryTtlS: 86400, defaultSessionTtlS: 3600,
}

/** A browser: a cookie jar that follows `Set-Cookie`. */
class Browser {
  jar = new Map<string, string>()
  constructor(cookies: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(cookies)) this.jar.set(k, v)
  }
  header(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ')
  }
  take(cookies: string[]) {
    for (const c of cookies) {
      const [pair, ...attrs] = c.split(';')
      const [name, ...v] = pair!.split('=')
      const value = v.join('=')
      if (attrs.some(a => a.trim() === 'Max-Age=0') || value === '') this.jar.delete(name!.trim())
      else this.jar.set(name!.trim(), value)
    }
  }
}
const setCookies = (res: Response): string[] => (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie()

let raw: ReturnType<typeof testDbRaw>['raw']
let sent: EmailMessage[]
let signIns: PendingAuthStore
let gate: Gate
let flow: ReturnType<typeof emailCodeAuth>

const send = async (msg: EmailMessage): Promise<SendResult> => {
  sent.push(msg)
  return { ok: true }
}

function setup({ keep = true }: { keep?: boolean } = {}) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  const t = testDbRaw(['retained-login'])
  raw = t.raw
  sent = []
  signIns = d1PendingAuthStore(t.db)
  gate = createGate({
    store: d1GrantStore(t.db),
    secret: SECRET,
    policy: domainPolicy(['openathena.ai'], ['read']),
    adminEmails: [ADMIN],
    audit: d1AuditSink(t.db),
    retained: { store: d1RetainedStore(t.db, LIMITS) },
    ...(keep ? { emailSignIns: signIns } : {}),
  })
  flow = emailCodeAuth({ gate, store: signIns, send, from: 'Auth <noreply@app.test>', linkFor: token => `https://app.test/auth/email/link?token=${token}` })
}

const req = (b: Browser, url = 'https://app.test/reports', init: RequestInit = {}) =>
  new Request(url, { ...init, headers: { cookie: b.header(), ...(init.headers as Record<string, string> | undefined) } })

/** Ask for a sign-in from `b`: its id. */
async function start(b: Browser, email: string): Promise<string> {
  const res = await flow.start({ request: req(b, 'https://app.test/auth/email/start', { method: 'POST', body: JSON.stringify({ email }) }) })
  b.take(setCookies(res))
  return ((await res.json()) as { id: string }).id
}
/** The newest message's code and link token. */
function delivered(): { code: string; token: string } {
  const text = sent.at(-1)!.text
  return { code: /\b(\d{6})\b/.exec(text)![1]!, token: /token=([\w-]+)/.exec(text)![1]! }
}
/** Sign in as `email` in `b` by tapping the link there: the sign-in's id. */
async function byLink(b: Browser, email: string): Promise<string> {
  const id = await start(b, email)
  b.take(setCookies(await flow.verifyLink({ request: req(b, `https://app.test/auth/email/link?token=${delivered().token}`) })))
  return id
}
/** Sign in as `email` in `b` by typing the code there. */
async function byCode(b: Browser, email: string): Promise<string> {
  const id = await start(b, email)
  const body = JSON.stringify({ id, code: delivered().code })
  b.take(setCookies(await flow.verifyCode({ request: req(b, 'https://app.test/auth/email/code', { method: 'POST', body }) })))
  return id
}

/** Who `b` is now: the active login's address, or why it's no one. */
async function who(b: Browser): Promise<string | null> {
  const r = await gate.authenticateResult(req(b), NOW, { logView: false })
  return r.auth?.kind === 'sso' ? r.auth.email : r.reason
}
/** The logins `b` can switch between, and which is active. */
async function logins(b: Browser) {
  return (await gate.retained!.accounts(req(b), NOW))!.accounts.map(a => [a.email, a.active])
}
/** Every retained login, oldest first. */
const rows = () => raw.prepare('SELECT sub, src, revoked_at FROM retained_sessions ORDER BY rowid').all()
/** When a sign-in was revoked (null: it wasn't). */
const revokedAt = async (id: string) => (await signIns.byId(id))!.revokedAt ?? null
/** A request carrying the selection `b` holds now, as a mutation must. */
const mutation = async (b: Browser) => req(b, 'https://app.test/api/auth/accounts', { headers: { [SELECTION_CONTEXT_HEADER]: (await gate.retained!.selection(req(b), NOW))! } })

describe('retained logins from email sign-ins', () => {
  beforeEach(() => setup())

  it('name their sign-ins; revoking one ends that login, and no other in the browser', async () => {
    const b = new Browser()
    const ann = await byLink(b, ANN)
    const bob = await byCode(b, BOB)
    expect(rows()).toEqual([
      { sub: emailSub(ANN), src: ann, revoked_at: null },
      { sub: emailSub(BOB), src: bob, revoked_at: null },
    ])
    expect([await who(b), await logins(b)]).toEqual([BOB, [[ANN, false], [BOB, true]]])

    expect(await gate.revokeSignIn(ann, NOW)).toBe(true)
    expect([await who(b), await logins(b)]).toEqual([BOB, [[BOB, true]]])
    expect(await gate.revokeSignIn(bob, NOW)).toBe(true)
    expect([await who(b), await logins(b)]).toEqual(['invalid', []])
    expect(raw.prepare('SELECT event, session_sub, reason FROM access_log ORDER BY id').all()).toEqual([
      { event: 'signin', session_sub: emailSub(ANN), reason: `link:${ann}` },
      { event: 'signin', session_sub: emailSub(BOB), reason: `code:${bob}` },
      { event: 'revoke', session_sub: emailSub(ANN), reason: `signin:${ann}` },
      { event: 'revoke', session_sub: emailSub(BOB), reason: `signin:${bob}` },
      { event: 'deny', session_sub: emailSub(BOB), reason: 'revoked' },
    ])
  })

  it('signing out of the active login revokes its sign-in; the others stay', async () => {
    const b = new Browser()
    const ann = await byLink(b, ANN)
    const bob = await byCode(b, BOB)
    b.take(await gate.signOutCookies(req(b), null, NOW))
    expect([await revokedAt(ann), await revokedAt(bob)]).toEqual([null, NOW_S])
    expect([await who(b), await logins(b)]).toEqual([null, [[ANN, false]]])
  })

  it('removing a login revokes its sign-in, and signing out of all revokes every one', async () => {
    const b = new Browser()
    const ann = await byLink(b, ANN)
    const bob = await byCode(b, BOB)
    const annLogin = (await gate.retained!.accounts(req(b), NOW))!.accounts.find(a => a.email === ANN)!.id
    await gate.retained!.remove(await mutation(b), annLogin, NOW)
    expect([await revokedAt(ann), await revokedAt(bob), await logins(b)]).toEqual([NOW_S, null, [[BOB, true]]])
    b.take(await gate.retained!.signOutAll(req(b), NOW))
    expect([await revokedAt(bob), b.jar.has('oa_auth_rs')]).toEqual([NOW_S, false])
  })

  it('a pre-retention cookie naming a sign-in keeps naming it once imported', async () => {
    const ann = await start(new Browser(), ANN)
    const b = new Browser({ oa_auth: await signSession(emailSub(ANN), SECRET, NOW, TTL_S, { src: ann }) })
    // The next sign-in in this browser starts its set, importing the cookie's login.
    const bob = await byCode(b, BOB)
    expect(rows()).toEqual([
      { sub: emailSub(ANN), src: ann, revoked_at: null },
      { sub: emailSub(BOB), src: bob, revoked_at: null },
    ])
    expect(await gate.revokeSignIn(ann, NOW)).toBe(true)
    expect(await logins(b)).toEqual([[BOB, true]])
  })
})

describe('a retained gate without `emailSignIns`', () => {
  beforeEach(() => setup({ keep: false }))

  it('records no sign-in on its logins, and signing out revokes none, as before', async () => {
    const b = new Browser()
    const ann = await byLink(b, ANN)
    expect([rows(), await who(b)]).toEqual([[{ sub: emailSub(ANN), src: null, revoked_at: null }], ANN])
    b.take(await gate.signOutCookies(req(b), null, NOW))
    expect([await who(b), await revokedAt(ann)]).toEqual([null, null])
  })
})
