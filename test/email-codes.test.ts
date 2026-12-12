/**
 * The email-code sign-in flow. A fake `SendEmail` captures each message, so a
 * test can read back the 6-digit code and magic-link token the real recipient
 * would — the whole path (start → deliver → verify → mint) runs, not a mock of
 * its middle.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccessEvent } from '../src/core/audit.js'
import { emailCodeAuth } from '../src/core/email-codes.js'
import type { EmailMessage, SendResult } from '../src/core/email.js'
import { createGate } from '../src/core/gate.js'
import { domainPolicy } from '../src/core/policy.js'
import { hashIp, hashToken } from '../src/core/tokens.js'
import { memoryPendingAuthStore } from '../src/testing/index.js'
import { memoryStore } from './memory-store.js'

const SECRET = 'test-secret-0123456789abcdef'
const NOW = Date.parse('2026-09-19T00:00:00Z')
const ALLOWED = 'user@openathena.ai'
const STRANGER = 'nope@example.com'

const setCookies = (res: Response): string[] => (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie()

let sent: EmailMessage[]
let logged: AccessEvent[]
let store: ReturnType<typeof memoryPendingAuthStore>
let flow: ReturnType<typeof emailCodeAuth>

const linkFor = (token: string) => `https://app.test/auth/email/link?token=${token}`

/** The code and the link token out of the one message we sent to `email`. */
function delivered(email: string): { code: string; token: string } {
  const msg = sent.find(m => m.to === email)
  if (!msg) throw new Error(`no email sent to ${email}`)
  const code = /\b(\d{6})\b/.exec(msg.text)?.[1]
  const token = /token=([\w-]+)/.exec(msg.text)?.[1]
  if (!code || !token) throw new Error('code/token not in message')
  return { code, token }
}

const startReq = (email: string) =>
  flow.start({ request: new Request('https://app.test/auth/email/start', { method: 'POST', body: JSON.stringify({ email }) }) })
const verifyCodeReq = (id: string, code: string) =>
  flow.verifyCode({
    request: new Request('https://app.test/auth/email/code', { method: 'POST', body: JSON.stringify({ id, code }) }),
  })
interface LinkReq {
  method?: 'GET' | 'POST'
  /** The `Cookie` header, e.g. the binder `start` set. */
  cookie?: string
  ua?: string
  /** Cloudflare's `cf.asOrganization`. */
  asOrg?: string
  next?: string
}
const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36'
/** The scanner that spent 380nwk's links: an IE 8 user-agent, from Barracuda's network. */
const BARRACUDA_UA = 'Mozilla/4.0 (compatible; MSIE 8.0; Windows NT 6.1; WOW64; Trident/4.0; SLCC2; .NET CLR 2.0.50727)'
const BARRACUDA_ORG = 'Barracuda Networks, Inc.'
const linkRequest = (token: string, { method = 'GET', cookie, ua = CHROME, asOrg, next = '/reports' }: LinkReq = {}) => {
  const headers: Record<string, string> = { 'User-Agent': ua }
  if (cookie) headers.Cookie = cookie
  const req = new Request(`https://app.test/auth/email/link?token=${token}&next=${encodeURIComponent(next)}`, { method, headers })
  return asOrg ? Object.assign(req, { cf: { asOrganization: asOrg } }) : req
}
const verifyLinkReq = (token: string, opts?: LinkReq) => flow.verifyLink({ request: linkRequest(token, opts) })
/** The binder `start` set, as a `Cookie` header. */
const binderOf = (res: Response): string => setCookies(res).find(c => c.startsWith('oa_auth_pending='))!.split(';')[0]!
/** A page's content (`<main>`), its script's data, and the headers that matter. */
async function linkPage(res: Response) {
  const html = await res.text()
  const csp = res.headers.get('content-security-policy')!
  return {
    status: res.status,
    main: /<main>(.*)<\/main>/s.exec(html)![1],
    cfg: JSON.parse(/const CFG = (.*);\n/.exec(html)![1]!) as unknown,
    headers: {
      type: res.headers.get('content-type'),
      cache: res.headers.get('cache-control'),
      csp: csp.replace(/nonce-[\w-]+/g, 'nonce-<n>'),
      referrer: res.headers.get('referrer-policy'),
    },
    setCookies: setCookies(res),
  }
}
const PAGE_HEADERS = {
  type: 'text/html; charset=utf-8',
  cache: 'no-store',
  csp: "default-src 'none'; script-src 'nonce-<n>'; style-src 'nonce-<n>'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  referrer: 'no-referrer',
}
const ENDPOINTS = { start: '/auth/email/start', code: '/auth/email/code' }
const CODE_FORM = '<form id="code"><input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="6-digit code" aria-label="6-digit code" required><button>Sign in</button></form>'
const deadMain = (email: string, next = '/reports') => [
  '<h1>This sign-in link has expired or was already used</h1>',
  '<p>Each link works once, within 15 minutes.</p>',
  `<form id="resend"><input type="email" name="email" value="${email}" placeholder="you@example.com" aria-label="Email" autocomplete="email" required><button>Email me a new link</button></form>`,
  CODE_FORM.replace('<form id="code">', '<form id="code" hidden>'),
  '<p id="msg" role="status"></p>',
  `<p><a href="${next}">Back to this site</a></p>`,
].join('')
const NOT_HERE_MAIN = [
  "<h1>This link can't sign in here</h1>",
  '<p>Enter the 6-digit code from the same email instead.</p>',
  CODE_FORM,
  '<p id="msg" role="status"></p>',
  '<p><a href="/reports">Back to this site</a></p>',
].join('')
const pollReq = (id: string) => flow.poll({ request: new Request(`https://app.test/auth/email/poll?id=${id}`) })

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  sent = []
  logged = []
  const gate = createGate({
    store: memoryStore(),
    secret: SECRET,
    policy: domainPolicy(['openathena.ai'], ['read']),
    audit: { log: async e => void logged.push(e) },
  })
  store = memoryPendingAuthStore()
  flow = emailCodeAuth({
    gate,
    store,
    send: async (msg): Promise<SendResult> => {
      sent.push(msg)
      return { ok: true }
    },
    from: 'Auth <noreply@app.test>',
    linkFor,
    ttlS: 900,
    maxAttempts: 3,
    rateLimit: { windowS: 900, maxPerEmail: 3 },
  })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('start — no allowlist oracle', () => {
  it('answers identically for an allowed and a not-allowed address', async () => {
    const allowed = (await (await startReq(ALLOWED)).json()) as Record<string, unknown>
    const stranger = (await (await startReq(STRANGER)).json()) as Record<string, unknown>
    // Same keys, same status, an opaque string id in both — nothing distinguishes
    // "on the allowlist" from "not".
    expect(Object.keys(allowed).sort()).toEqual(['id', 'status'])
    expect(Object.keys(stranger).sort()).toEqual(['id', 'status'])
    expect([allowed.status, stranger.status]).toEqual(['sent', 'sent'])
    expect([typeof allowed.id, typeof stranger.id]).toEqual(['string', 'string'])
  })

  it('mails only the allowed address, though both got the same response', async () => {
    await startReq(ALLOWED)
    await startReq(STRANGER)
    expect(sent.map(m => m.to)).toEqual([ALLOWED])
  })

  it('rejects a malformed address — a client error, not an allowlist signal', async () => {
    expect((await (await startReq('not-an-email')).json()) as unknown).toEqual({ status: 'invalid-email' })
  })
})

describe('verifyCode — the cross-device rescue', () => {
  it('mints a session into this response for the right code', async () => {
    const { id } = (await (await startReq(ALLOWED)).json()) as { id: string }
    const { code } = delivered(ALLOWED)
    const res = await verifyCodeReq(id, code)
    expect([res.status, await res.json()]).toEqual([200, { ok: true }])
    expect(setCookies(res).some(c => c.startsWith('oa_auth='))).toBe(true)
  })

  it('is single-use: the same code cannot mint twice', async () => {
    const { id } = (await (await startReq(ALLOWED)).json()) as { id: string }
    const { code } = delivered(ALLOWED)
    await verifyCodeReq(id, code)
    const second = await verifyCodeReq(id, code)
    expect([second.status, await second.json()]).toEqual([400, { ok: false }])
    expect(setCookies(second).some(c => c.startsWith('oa_auth='))).toBe(false)
  })

  it('rejects the wrong code and locks the row after too many guesses', async () => {
    const { id } = (await (await startReq(ALLOWED)).json()) as { id: string }
    const { code } = delivered(ALLOWED)
    const wrong = code === '000000' ? '111111' : '000000'
    const statuses = [
      (await verifyCodeReq(id, wrong)).status,
      (await verifyCodeReq(id, wrong)).status,
      (await verifyCodeReq(id, wrong)).status,
      // Even the *right* code is refused once the attempt cap is spent.
      (await verifyCodeReq(id, code)).status,
    ]
    expect(statuses).toEqual([400, 400, 400, 400])
  })

  it('rejects an expired code', async () => {
    const { id } = (await (await startReq(ALLOWED)).json()) as { id: string }
    const { code } = delivered(ALLOWED)
    vi.setSystemTime(NOW + 901_000)
    const res = await verifyCodeReq(id, code)
    expect([res.status, await res.json()]).toEqual([400, { ok: false }])
  })

  it('gives the same {ok:false} for an unknown id as for a wrong code', async () => {
    const res = await verifyCodeReq('no-such-id', '123456')
    expect([res.status, await res.json()]).toEqual([400, { ok: false }])
  })
})

describe('start — binds the browser that asked', () => {
  it('sets the same short-lived binder cookie on every answer, allowed or not; the row keeps its hash', async () => {
    const allowed = await startReq(ALLOWED)
    const stranger = await startReq(STRANGER)
    const shape = (res: Response) => setCookies(res).map(c => c.replace(/^oa_auth_pending=[\w-]+;/, 'oa_auth_pending=<binder>;'))
    const cookie = 'oa_auth_pending=<binder>; HttpOnly; Secure; SameSite=Lax; Path=/auth/email/; Max-Age=900'
    expect([shape(allowed), shape(stranger)]).toEqual([[cookie], [cookie]])
    const binder = binderOf(allowed).slice('oa_auth_pending='.length)
    expect([...store.rows.values()].map(r => r.binderHash)).toEqual([await hashToken(binder)])
  })
})

describe('verifyLink — opened in the browser that asked', () => {
  it('signs in at once, clears the binder, and redirects to next', async () => {
    const cookie = binderOf(await startReq(ALLOWED))
    const { token } = delivered(ALLOWED)
    const res = await verifyLinkReq(token, { cookie })
    expect([res.status, res.headers.get('location')]).toEqual([302, '/reports'])
    expect(setCookies(res).map(c => c.split('=')[0])).toEqual(['oa_auth', 'oa_auth_pending'])
    expect(setCookies(res)[1]).toBe('oa_auth_pending=; HttpOnly; Secure; SameSite=Lax; Path=/auth/email/; Max-Age=0')
    expect([...store.rows.values()].map(r => r.consumedAt)).toEqual([NOW / 1000])
  })

  it.each(['https://evil.test/', '//evil.test/', '/\\evil.test/', '/\t/evil.test/'])('never redirects off the site, for next %j', async next => {
    const cookie = binderOf(await startReq(ALLOWED))
    const res = await verifyLinkReq(delivered(ALLOWED).token, { cookie, next })
    expect([res.status, res.headers.get('location')]).toEqual([302, '/'])
  })

  it("doesn't count another request's binder: a stale one gets the page", async () => {
    const stale = binderOf(await startReq(ALLOWED))
    sent = []
    await startReq(ALLOWED)
    const res = await linkPage(await verifyLinkReq(delivered(ALLOWED).token, { cookie: stale }))
    expect([res.status, res.setCookies, [...store.rows.values()].map(r => r.consumedAt)]).toEqual([200, [], [null, null]])
  })
})

describe('verifyLink — opened anywhere else', () => {
  it('a GET spends nothing: a page that signs in from script, once shown', async () => {
    await startReq(ALLOWED)
    const { token } = delivered(ALLOWED)
    expect(await linkPage(await verifyLinkReq(token))).toEqual({
      status: 200,
      main: `<h1 id="h">Sign in to this site</h1><form id="f" method="post" action="/auth/email/link?token=${token}&amp;next=%2Freports"><button>Sign in</button></form>`,
      cfg: { auto: true, next: '/reports', ...ENDPOINTS },
      headers: PAGE_HEADERS,
      setCookies: [],
    })
    expect([...store.rows.values()].map(r => r.consumedAt)).toEqual([null])
  })

  it("its POST signs in and spends the link; then it's a dead link", async () => {
    await startReq(ALLOWED)
    const { token } = delivered(ALLOWED)
    const res = await verifyLinkReq(token, { method: 'POST' })
    expect([res.status, res.headers.get('location'), setCookies(res).map(c => c.split('=')[0])]).toEqual([302, '/reports', ['oa_auth']])
    expect([...store.rows.values()].map(r => r.consumedAt)).toEqual([NOW / 1000])
    expect((await linkPage(await verifyLinkReq(token, { method: 'POST' }))).main).toBe(deadMain(ALLOWED))
  })
})

describe('verifyLink — mail scanners never sign in', () => {
  it.each([
    ['GET', 'Barracuda (IE 8, its network)', BARRACUDA_UA, BARRACUDA_ORG, 'obsolete browser'],
    ['POST', 'a mail-security network', CHROME, BARRACUDA_ORG, 'mail-security network'],
    ['POST', 'an obsolete browser', BARRACUDA_UA, undefined, 'obsolete browser'],
    ['POST', 'a preview agent', 'Mozilla/5.0 (compatible; Proofpoint URL Defense)', undefined, 'mail scanner'],
  ] as const)('a %s from %s: the code page, nothing spent, logged as a preview', async (method, _label, ua, asOrg, reason) => {
    const { id } = (await (await startReq(ALLOWED)).json()) as { id: string }
    const { token, code } = delivered(ALLOWED)
    expect(await linkPage(await verifyLinkReq(token, { method, ua, asOrg }))).toEqual({
      status: 200,
      main: NOT_HERE_MAIN,
      cfg: { id, next: '/reports', ...ENDPOINTS },
      headers: PAGE_HEADERS,
      setCookies: [],
    })
    expect([...store.rows.values()].map(r => r.consumedAt)).toEqual([null])
    expect(logged.map(({ event, sessionSub, reason, ua: loggedUa, asOrg: org }) => ({ event, sessionSub, reason, ua: loggedUa, asOrg: org }))).toEqual([
      { event: 'preview', sessionSub: `e:${ALLOWED}`, reason, ua, asOrg: asOrg ?? null },
    ])
    // The person's code still works.
    const res = await verifyCodeReq(id, code)
    expect([res.status, await res.json()]).toEqual([200, { ok: true }])
  })
})

describe("verifyLink — a link that can't sign in says why", () => {
  it('unknown: the page, no session, an empty address', async () => {
    const res = await linkPage(await verifyLinkReq('nope'))
    expect([res.status, res.main, res.cfg, res.setCookies]).toEqual([200, deadMain(''), { next: '/reports', ...ENDPOINTS }, []])
  })

  it('expired: the page, with the address filled in', async () => {
    const cookie = binderOf(await startReq(ALLOWED))
    vi.setSystemTime(NOW + 901_000)
    const res = await linkPage(await verifyLinkReq(delivered(ALLOWED).token, { cookie }))
    expect([res.status, res.main, res.setCookies]).toEqual([200, deadMain(ALLOWED), []])
  })

  it('posts to the endpoints given, as paths when on this origin', async () => {
    flow = emailCodeAuth({
      gate: createGate({ store: memoryStore(), secret: SECRET, policy: domainPolicy(['openathena.ai'], ['read']) }),
      store,
      send: async () => ({ ok: true }),
      from: 'Auth <noreply@app.test>',
      linkFor,
      endpoints: { start: '/api/email/begin', code: 'https://auth.app.test/code' },
    })
    expect((await linkPage(await verifyLinkReq('nope'))).cfg).toEqual({ next: '/reports', start: '/api/email/begin', code: 'https://auth.app.test/code' })
  })

  it('leads back to a safe next', async () => {
    const res = await linkPage(await verifyLinkReq('nope', { next: '//evil.test/' }))
    expect([res.main, res.cfg]).toEqual([deadMain('', '/'), { next: '/', ...ENDPOINTS }])
  })
})

describe('poll', () => {
  it('reports pending, then used, and never confirms an unknown id exists', async () => {
    const { id } = (await (await startReq(ALLOWED)).json()) as { id: string }
    expect((await (await pollReq(id)).json()) as unknown).toEqual({ status: 'pending' })
    const { token } = delivered(ALLOWED)
    await verifyLinkReq(token, { method: 'POST' })
    expect((await (await pollReq(id)).json()) as unknown).toEqual({ status: 'used' })
    expect((await (await pollReq('no-such-id')).json()) as unknown).toEqual({ status: 'expired' })
  })
})

describe('rate limiting', () => {
  it('stops mailing an address after the cap, still answering "sent"', async () => {
    for (let i = 0; i < 5; i++) await startReq(ALLOWED)
    // maxPerEmail is 3; the 4th and 5th start send no mail.
    expect(sent.length).toBe(3)
    const last = (await (await startReq(ALLOWED)).json()) as Record<string, unknown>
    expect(last.status).toBe('sent')
  })

  it('caps sends per source IP across addresses, storing the hashed IP', async () => {
    const IP = '203.0.113.7'
    const gate = createGate({ store: memoryStore(), secret: SECRET, policy: domainPolicy(['openathena.ai'], ['read']) })
    const st = memoryPendingAuthStore()
    // maxPerEmail high so the per-address cap can't be what stops us; maxPerIp = 2.
    const local = emailCodeAuth({
      gate,
      store: st,
      send: async (msg): Promise<SendResult> => {
        sent.push(msg)
        return { ok: true }
      },
      from: 'Auth <noreply@app.test>',
      linkFor,
      rateLimit: { maxPerEmail: 100, maxPerIp: 2 },
    })
    const fromIp = (email: string) =>
      local.start({
        request: new Request('https://app.test/auth/email/start', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'CF-Connecting-IP': IP },
          body: JSON.stringify({ email }),
        }),
      })

    await fromIp('a@openathena.ai')
    await fromIp('b@openathena.ai')
    const third = (await (await fromIp('c@openathena.ai')).json()) as Record<string, unknown>

    // Two distinct addresses mailed, the third capped — but the response shape
    // is unchanged, so the cap isn't observable as a distinct answer.
    expect(sent.map(m => m.to)).toEqual(['a@openathena.ai', 'b@openathena.ai'])
    expect(third.status).toBe('sent')
    // Every stored row carries the HMAC of the IP (never the raw address), by
    // the same `hashIp` scheme the access log uses.
    const expected = await hashIp(IP, SECRET)
    expect([...st.rows.values()].map(r => r.ipHash)).toEqual([expected, expected])
  })

  it('skips the per-IP cap gracefully when no IP header is present', async () => {
    // The default flow sends with no CF-Connecting-IP; per-IP must not throw or
    // block, and rows record a null ipHash.
    const res = (await (await startReq(ALLOWED)).json()) as Record<string, unknown>
    expect(res.status).toBe('sent')
    expect([...store.rows.values()].map(r => r.ipHash)).toEqual([null])
  })
})

describe('start — waitUntil defers delivery', () => {
  it('schedules the send instead of awaiting it inline', async () => {
    const scheduled: Promise<unknown>[] = []
    let release!: () => void
    const gate = createGate({ store: memoryStore(), secret: SECRET, policy: domainPolicy(['openathena.ai'], ['read']) })
    const local = emailCodeAuth({
      gate,
      store: memoryPendingAuthStore(),
      // Delivery blocks until released, so "already delivered" would prove it
      // was awaited inline.
      send: async (msg): Promise<SendResult> => {
        await new Promise<void>(r => {
          release = () => {
            sent.push(msg)
            r()
          }
        })
        return { ok: true }
      },
      from: 'Auth <noreply@app.test>',
      linkFor,
    })

    const res = await local.start({
      request: new Request('https://app.test/auth/email/start', {
        method: 'POST',
        body: JSON.stringify({ email: ALLOWED }),
      }),
      waitUntil: p => scheduled.push(p),
    })
    const parsed = (await res.json()) as Record<string, unknown>

    // The response is back and exactly one send was handed to waitUntil, but no
    // mail has been delivered yet — it wasn't awaited inline.
    expect([parsed.status, typeof parsed.id]).toEqual(['sent', 'string'])
    expect([scheduled.length, sent.length]).toEqual([1, 0])

    // Draining the scheduled work delivers it.
    release()
    await scheduled[0]
    expect(sent.map(m => m.to)).toEqual([ALLOWED])
  })
})
