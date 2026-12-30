/**
 * Verify to complete (`specs/done/verified-actions.md`): a sign-in started with the app's `ref` hands it back once,
 * through `gate.consumeRef`, to the session that sign-in minted, in the browser that asked for it. Over the real D1
 * schema.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { d1AuditSink, d1GrantStore, d1PendingAuthStore } from '../src/adapters/d1.js'
import { d1RetainedStore } from '../src/adapters/d1-retained.js'
import { emailCodeAuth } from '../src/core/email-codes.js'
import type { EmailMessage, SendResult } from '../src/core/email.js'
import { createGate, type Gate } from '../src/core/gate.js'
import { anyEmailPolicy } from '../src/core/policy.js'
import type { RetainedLimits } from '../src/core/retained-store.js'
import type { PendingAuthStore } from '../src/core/store.js'
import { Browser, setCookies } from './browser-jar.js'
import { testDbRaw } from './d1-shim.js'

const SECRET = 'test-secret-0123456789abcdef'
const NOW = Date.parse('2026-12-25T00:00:00Z')
const NOW_S = NOW / 1000
const ANN = 'ann@example.com'
const BOB = 'bob@example.com'
const DONE = '/contribute/done'
const LIMITS: RetainedLimits = {
  sessions: 4, pending: 2, gateBrowserSets: 50, gatePending: 50,
  browserTtlS: 30 * 86400, pendingTtlS: 600, retryTtlS: 86400, defaultSessionTtlS: 3600,
}

let raw: ReturnType<typeof testDbRaw>['raw']
let sent: EmailMessage[]
let signIns: PendingAuthStore
let gate: Gate
let flow: ReturnType<typeof emailCodeAuth>

const send = async (msg: EmailMessage): Promise<SendResult> => {
  sent.push(msg)
  return { ok: true }
}

function setup({ retained = false, keep = true }: { retained?: boolean; keep?: boolean } = {}) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  const t = testDbRaw(retained ? ['retained-login'] : [])
  raw = t.raw
  sent = []
  signIns = d1PendingAuthStore(t.db)
  gate = createGate({
    store: d1GrantStore(t.db),
    secret: SECRET,
    policy: anyEmailPolicy(['verified']),
    audit: d1AuditSink(t.db),
    ...(keep ? { emailSignIns: signIns } : {}),
    ...(retained ? { retained: { store: d1RetainedStore(t.db, LIMITS) } } : {}),
  })
  flow = emailCodeAuth({ gate, store: signIns, send, from: 'Auth <noreply@app.test>', linkFor: token => `https://app.test/auth/email/link?token=${token}` })
}

afterEach(() => {
  vi.useRealTimers()
})

const req = (b: Browser, url = 'https://app.test/', init: RequestInit = {}) =>
  new Request(url, { ...init, headers: { cookie: b.header(), ...(init.headers as Record<string, string> | undefined) } })

/** Ask for a sign-in from `b`, with whatever `start` takes: the answer's status and body. */
async function start(b: Browser, body: Record<string, unknown>): Promise<[number, Record<string, unknown>]> {
  const res = await flow.start({ request: req(b, 'https://app.test/auth/email/start', { method: 'POST', body: JSON.stringify(body) }) })
  b.take(setCookies(res))
  return [res.status, (await res.json()) as Record<string, unknown>]
}
/** Ask from `b` for a sign-in that finishes the action `ref` names, landing on `next`: its id. */
async function stage(b: Browser, email: string, ref: string, next = DONE): Promise<string> {
  const [, body] = await start(b, { email, ref, next })
  return body.id as string
}
/** The code and link token in the `n`th message sent (default the newest). */
function delivered(n = -1): { code: string; token: string } {
  const text = sent.at(n)!.text
  return { code: /\b(\d{6})\b/.exec(text)![1]!, token: /token=([\w-]+)/.exec(text)![1]! }
}
/** Open a link in `b` as a person would: its `GET`, then the page's `POST` when it shows one. Each step's answer. */
async function open(b: Browser, token: string): Promise<string[]> {
  const url = `https://app.test/auth/email/link?token=${token}`
  const steps: string[] = []
  for (const method of ['GET', 'POST'] as const) {
    const res = await flow.verifyLink({ request: req(b, url, { method }) })
    b.take(setCookies(res))
    steps.push([method, res.status, res.headers.get('location')].filter(x => x !== null).join(' '))
    if (res.status !== 200) break
  }
  return steps
}
async function typeCode(b: Browser, id: string, code: string): Promise<unknown> {
  const res = await flow.verifyCode({ request: req(b, 'https://app.test/auth/email/code', { method: 'POST', body: JSON.stringify({ id, code }) }) })
  b.take(setCookies(res))
  return res.json()
}
const consume = (from: Browser | Request, id: string) => gate.consumeRef(from instanceof Browser ? req(from) : from, id, NOW)
/** Who `b` is now: its address, or why it's no one. */
async function who(b: Browser): Promise<string | null> {
  const r = await gate.authenticateResult(req(b), NOW, { logView: false })
  return r.auth?.kind === 'sso' ? r.auth.email : r.reason
}
const signInRows = () => raw.prepare('SELECT email, ref, next, consumed_at, ref_spent_at, revoked_at FROM pending_auth ORDER BY rowid').all()

describe('a sign-in started with a ref', () => {
  beforeEach(() => setup())

  it('hands the ref back once, to the browser that asked, after its link', async () => {
    const a = new Browser()
    const id = await stage(a, ANN, 'draft-1')
    expect(await open(a, delivered().token)).toEqual([`GET 302 ${DONE}?signin=${id}`])
    expect([await consume(a, id), await consume(a, id)]).toEqual([{ ref: 'draft-1' }, null])
    expect(signInRows()).toEqual([{ email: ANN, ref: 'draft-1', next: DONE, consumed_at: NOW_S, ref_spent_at: NOW_S, revoked_at: null }])
  })

  it('and after its code', async () => {
    const a = new Browser()
    const id = await stage(a, ANN, 'draft-1')
    expect(await typeCode(a, id, delivered().code)).toEqual({ ok: true })
    expect([await who(a), await consume(a, id), await consume(a, id)]).toEqual([ANN, { ref: 'draft-1' }, null])
  })

  it('voids it when the link is opened in another browser: the address is verified there, the action is not', async () => {
    // Someone stages an action against ann's address, and ann opens the mail in her own browser.
    const asker = new Browser()
    const ann = new Browser()
    const id = await stage(asker, ANN, 'their-draft')
    expect(await open(ann, delivered().token)).toEqual(['GET 200', `POST 302 ${DONE}?signin=${id}`])
    expect([await who(ann), await consume(ann, id), await consume(asker, id)]).toEqual([ANN, null, null])
    expect(signInRows()).toEqual([{ email: ANN, ref: 'their-draft', next: DONE, consumed_at: NOW_S, ref_spent_at: NOW_S, revoked_at: null }])
  })

  it('voids it when the code is typed in another browser', async () => {
    const asker = new Browser()
    const other = new Browser()
    const id = await stage(asker, ANN, 'their-draft')
    expect(await typeCode(other, id, delivered().code)).toEqual({ ok: true })
    expect([await who(other), await consume(other, id)]).toEqual([ANN, null])
  })

  it('gives nothing to any other session, or to a share link', async () => {
    const a = new Browser()
    const b = new Browser()
    const ann = await stage(a, ANN, 'ann-draft')
    await open(a, delivered().token)
    const bob = await stage(b, BOB, 'bob-draft')
    await open(b, delivered().token)
    const { token } = await gate.mint({ scopes: ['verified'], createdBy: 'test' }, NOW)
    const keyed = new Request(`https://app.test/?key=${token}`)
    expect([await consume(a, bob), await consume(b, ann), await consume(keyed, ann), await consume(new Browser(), ann)]).toEqual([null, null, null, null])
    expect([await consume(a, ann), await consume(b, bob)]).toEqual([{ ref: 'ann-draft' }, { ref: 'bob-draft' }])
  })

  it('gives nothing once the sign-in is revoked', async () => {
    const a = new Browser()
    const id = await stage(a, ANN, 'draft-1')
    await open(a, delivered().token)
    expect(await gate.revokeSignIn(id, NOW)).toBe(true)
    expect([await who(a), await consume(a, id)]).toEqual(['invalid', null])
    expect(signInRows()).toEqual([{ email: ANN, ref: 'draft-1', next: DONE, consumed_at: NOW_S, ref_spent_at: null, revoked_at: NOW_S }])
  })

  it('takes a ref of up to 256 bytes, and nothing else', async () => {
    const a = new Browser()
    const answers: [number, unknown][] = []
    for (const ref of ['é'.repeat(128), `${'é'.repeat(128)}x`, '', 7, ['x']]) {
      const [status, body] = await start(a, { email: ANN, ref })
      answers.push([status, body.status])
    }
    expect(answers).toEqual([[200, 'sent'], [400, 'invalid-ref'], [400, 'invalid-ref'], [400, 'invalid-ref'], [400, 'invalid-ref']])
    expect(sent.map(m => m.to)).toEqual([ANN])
  })

  it('keeps two for one address apart, in one browser', async () => {
    const a = new Browser()
    const first = await stage(a, ANN, 'draft-1')
    const second = await stage(a, ANN, 'draft-2', '/downloads/ready')
    expect(await open(a, delivered(0).token)).toEqual([`GET 302 ${DONE}?signin=${first}`])
    expect(await consume(a, first)).toEqual({ ref: 'draft-1' })
    expect(await open(a, delivered(1).token)).toEqual([`GET 302 /downloads/ready?signin=${second}`])
    expect([await consume(a, second), await consume(a, first)]).toEqual([{ ref: 'draft-2' }, null])
  })

  it("never lands off the site: an unsafe next falls back to the app's default", async () => {
    const a = new Browser()
    const id = await stage(a, ANN, 'draft-1', '//evil.test/x')
    expect(await open(a, delivered().token)).toEqual([`GET 302 /?signin=${id}`])
  })
})

describe('a sign-in without a ref', () => {
  beforeEach(() => setup())

  it("lands on its own next, unmarked, with nothing to consume", async () => {
    const a = new Browser()
    const [, body] = await start(a, { email: ANN, next: '/inbox' })
    expect(await open(a, delivered().token)).toEqual(['GET 302 /inbox'])
    expect(await consume(a, body.id as string)).toBe(null)
  })

  it('still signs in on a database without 0012, which can take no ref', async () => {
    for (const col of ['ref', 'next', 'ref_spent_at']) raw.exec(`ALTER TABLE pending_auth DROP COLUMN ${col}`)
    const a = new Browser()
    const [, body] = await start(a, { email: ANN })
    expect(await typeCode(a, body.id as string, delivered().code)).toEqual({ ok: true })
    expect(await who(a)).toBe(ANN)
    await expect(start(a, { email: BOB, ref: 'draft-1' })).rejects.toThrow('table pending_auth has no column named ref')
  })

  it("won't take a ref on a database without 0009, which couldn't tell the browser that asked", async () => {
    raw.exec('ALTER TABLE pending_auth DROP COLUMN binder_hash')
    await expect(start(new Browser(), { email: ANN, ref: 'draft-1' })).rejects.toThrow('table pending_auth has no column named binder_hash')
  })
})

describe('retained mode', () => {
  beforeEach(() => setup({ retained: true }))

  it('hands the ref back to the login that sign-in made, while it is the active one', async () => {
    const a = new Browser()
    const ann = await stage(a, ANN, 'draft-1')
    expect(await open(a, delivered().token)).toEqual([`GET 302 ${DONE}?signin=${ann}`])
    const [, bob] = await start(a, { email: BOB })
    expect(await typeCode(a, bob.id as string, delivered().code)).toEqual({ ok: true })
    expect([await who(a), await consume(a, ann)]).toEqual([BOB, null])
  })

  it('hands it back once', async () => {
    const a = new Browser()
    const id = await stage(a, ANN, 'draft-1')
    await open(a, delivered().token)
    expect([await consume(a, id), await consume(a, id)]).toEqual([{ ref: 'draft-1' }, null])
  })
})

describe('without `emailSignIns`', () => {
  beforeEach(() => setup({ keep: false }))

  it('signs in on a database without 0009 and 0010: a link takes a tap even where it was asked for, until 0009', async () => {
    for (const col of ['binder_hash', 'revoked_at']) raw.exec(`ALTER TABLE pending_auth DROP COLUMN ${col}`)
    const a = new Browser()
    await start(a, { email: ANN })
    expect(await open(a, delivered().token)).toEqual(['GET 200', 'POST 302 /'])
    expect(await who(a)).toBe(ANN)
    const [, bob] = await start(a, { email: BOB })
    expect(await typeCode(a, bob.id as string, delivered().code)).toEqual({ ok: true })
    expect(await who(a)).toBe(BOB)
    raw.exec('ALTER TABLE pending_auth ADD COLUMN binder_hash TEXT')
    await start(a, { email: ANN })
    expect(await open(a, delivered().token)).toEqual(['GET 302 /'])
    expect(await who(a)).toBe(ANN)
  })

  it("the gate can't consume, and `start` won't take a ref", async () => {
    await expect(gate.consumeRef(req(new Browser()), 'x', NOW)).rejects.toThrow('consumeRef: the gate has no `emailSignIns` store that keeps refs')
    await expect(start(new Browser(), { email: ANN, ref: 'draft-1' })).rejects.toThrow(
      "emailCodeAuth: a `ref` needs the gate's `emailSignIns`, and a store with `spendRef`",
    )
  })
})
