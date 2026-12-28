// A public site's telemetry: error fingerprints, caps across visits, the Slack ceiling and backlog, anonymous
// visitors, the session log on by default with a per-client throttle, and the preset end to end (Slack and the
// admin pages).
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { activityFeed, errorFingerprint, sessionTag, type ActivityEvent } from '../src/activity/index.js'
import { slackActivitySink } from '../src/activity/slack.js'
import { d1ActivityStore } from '../src/adapters/d1-activity.js'
import { d1SessionLogStore } from '../src/adapters/d1-session-log.js'
import { FOREVER_MS, type SlogEvent } from '../src/core/session-log-shape.js'
import { type AdminAccess, brokerAdmin, placeLabel, publicSiteTelemetry, uaLabel, visitorOf } from '../src/public-site/index.js'
import { createGate } from '../src/core/gate.js'
import { d1GrantStore } from '../src/adapters/d1.js'
import { sessionLogRoutes } from '../src/session-log/index.js'
import { testDbRaw } from './d1-shim.js'

const ORIGIN = 'https://site.example'
const CHROME_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const close: (() => void)[] = []
afterEach(() => { close.splice(0).forEach(done => done()) })

/** A fake Slack: every call recorded as `[method, body]`; posts get sequential timestamps. */
function fakeSlack() {
  const calls: [string, Record<string, unknown>][] = []
  let ts = 0
  const fetch = (async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    const method = String(url).replace('https://slack.com/api/', '')
    calls.push([method, body])
    if (method === 'conversations.history') return Response.json({ ok: true, messages: [] })
    return Response.json({ ok: true, ts: method === 'chat.update' ? body.ts : `${++ts}.000` })
  }) as typeof globalThis.fetch
  /** Texts of new posts (`thread` true: replies only). */
  const posts = (thread?: boolean) => calls
    .filter(([m, b]) => m === 'chat.postMessage' && (thread === undefined || (b.thread_ts !== undefined) === thread))
    .map(([, b]) => b.text as string)
  return { calls, fetch, posts }
}

describe('errorFingerprint', () => {
  const at = (frame: string) => `TypeError: x is undefined\n    at Xe (${frame})\n    at https://hbt.example/assets/vendor-AbCdEf12.js:3:4`
  const err = (o: Partial<SlogEvent>): SlogEvent => ({ t: 1, k: 'error', msg: 'TypeError: x is undefined', ...o } as SlogEvent)
  const fp = (e: SlogEvent) => errorFingerprint(e, 'https://hbt.example')

  it('is the same across visits and deploys (asset hash, line:column, query, ids), and differs by message, kind or own frame', async () => {
    const base = await fp(err({ st: at('https://hbt.example/assets/index-DLIQzlIj.js:1:2345') }))
    expect([
      await fp(err({ st: at('https://hbt.example/assets/index-Zz9Yy8Xx.js:1:9999') })),
      await fp(err({ st: 'Xe@https://hbt.example/assets/index-QQQQQQQQ.js:1:22\n@https://hbt.example/assets/vendor-AbCdEf12.js:3:4' })),
      await fp(err({ st: at('/assets/index-DLIQzlIj.js:1:2345') })),
      await fp(err({ msg: 'TypeError: y is undefined', st: at('https://hbt.example/assets/index-DLIQzlIj.js:1:2345') })),
      await fp(err({ k: 'reject', st: at('https://hbt.example/assets/index-DLIQzlIj.js:1:2345') })),
      await fp(err({ st: at('https://hbt.example/assets/plot-DLIQzlIj.js:1:2345') })),
    ].map(x => x === base)).toEqual([true, true, true, false, false, false])
    expect(base).toMatch(/^[0-9a-f]{16}$/)
  })

  it("a failed request's is its status, method and path, ids and query aside", async () => {
    const api = (u: string, s = 500) => fp({ t: 1, k: 'api', m: 'GET', u, s } as SlogEvent)
    const first = await api('/api/files/123?x=1')
    expect([await api('/api/files/456'), await api('/api/files/123', 502), await api('/api/other/1')].map(x => x === first)).toEqual([true, false, false])
  })
})

describe('caps and the ceiling', () => {
  function setup(o: { caps?: { perFingerprint: number }; ceiling?: { perMinute: number; backlog?: number } }) {
    const { db, raw } = testDbRaw(['activity'])
    close.push(() => raw.close())
    const slack = fakeSlack()
    let clock = 1000
    const feed = activityFeed({
      store: d1ActivityStore(db, { caps: true }),
      sinks: [slackActivitySink({ id: 'staff', staffOnly: true, token: 'fake-test-token', channel: 'C1', fetch: slack.fetch })],
      now: () => clock,
      ...(o.caps ? { caps: { ...o.caps, href: fp => `${ORIGIN}/admin/telemetry/errors/${fp}` } } : {}),
      ...(o.ceiling ? { ceiling: { ...o.ceiling, href: `${ORIGIN}/admin/telemetry` } } : {}),
    })
    /** Visitor `i`'s error, in its own burst. */
    const visit = (i: number, more: Partial<ActivityEvent> = {}) => feed.record({
      id: `e${i}`, actor: { id: `visitor:${i}`, name: `visitor ${i}`, via: 'public' }, origin: ORIGIN, ts: clock,
      kind: 'error', line: 'TypeError: x is undefined', sessionId: `tab-${i}`, fp: 'f00d', ...more,
    })
    return { feed, slack, visit, raw, at: (s: number) => { clock = s } }
  }

  it('posts a fingerprint in full in at most N visits per window; past it, a count linked to all of them', async () => {
    const t = setup({ caps: { perFingerprint: 2 } })
    for (const i of [1, 2, 3]) {
      await t.visit(i)
      await t.feed.flush()
    }
    const line = (i: number) => `*1 error*\n• ${sessionTag(`tab-${i}`)} 00:16 TypeError: x is undefined`
    expect(t.slack.posts(true).filter(p => p.startsWith('*1 error*'))).toEqual([
      line(1),
      line(2),
      `*1 error*\n• ${sessionTag('tab-3')} 00:16 \`TypeError: x is undefined\` (<${ORIGIN}/admin/telemetry/errors/f00d|also in 2 other visits in 24 h>)`,
    ])
  })

  it('a burst that had a slot keeps it as it grows, and a store without caps drops fingerprints', async () => {
    const t = setup({ caps: { perFingerprint: 1 } })
    await t.visit(1)
    await t.feed.flush()
    await t.visit(1, { id: 'e1b', line: 'TypeError: x is undefined' })
    await t.feed.flush()
    expect(t.slack.calls.filter(([m, b]) => m === 'chat.update' && String(b.text).startsWith('*2 errors*')).map(([, b]) => b.text)).toEqual([
      `*2 errors*\n• ${sessionTag('tab-1')} 00:16 TypeError: x is undefined ×2`,
    ])
    const { db, raw } = testDbRaw(['activity'])
    close.push(() => raw.close())
    const plain = activityFeed({ store: d1ActivityStore(db) })
    await plain.record({ id: 'p1', actor: { id: 'a', name: 'a', via: 'public' }, origin: ORIGIN, ts: 1, kind: 'error', line: 'x', fp: 'f00d' })
    expect(() => activityFeed({ store: d1ActivityStore(db), caps: {} })).toThrow('activity: caps need a store with fingerprints')
  })

  it('holds sends past the per-minute ceiling for the next minute', async () => {
    const t = setup({ ceiling: { perMinute: 1 } })
    await t.visit(1)
    await t.visit(2)
    const first = (await t.feed.flush()).map(d => d.status)
    t.at(1060)
    expect([first, (await t.feed.flush()).map(d => d.status)]).toEqual([['sent', 'throttled'], ['sent']])
  })

  it('collapses a backlog past its limit to one notice, and posts a skipped burst that grows as new', async () => {
    const t = setup({ ceiling: { perMinute: 100, backlog: 2 } })
    for (const i of [1, 2, 3]) await t.visit(i)
    const skipped = (await t.feed.flush()).map(d => d.status)
    expect([skipped, t.slack.posts(), await t.feed.flush()]).toEqual([
      ['skipped', 'skipped', 'skipped'],
      [`3 bursts not posted: more than 2 were waiting: <${ORIGIN}/admin/telemetry|see them there>`],
      [],
    ])
    await t.visit(1, { id: 'e1b' })
    expect((await t.feed.flush()).map(d => d.status)).toEqual(['sent'])
  })
})

describe('visitors', () => {
  const req = (ua: string | null, ip = '203.0.113.5') => {
    const r = new Request(`${ORIGIN}/`, { headers: { ...(ua ? { 'user-agent': ua } : {}), 'cf-connecting-ip': ip } })
    Object.defineProperty(r, 'cf', { value: { city: 'Jersey City', regionCode: 'NJ', country: 'US' } })
    return r
  }
  const DAY = Date.UTC(2026, 11, 24, 15)

  it('labels browsers, systems and places coarsely', () => {
    expect([
      CHROME_MAC,
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      null,
    ].map(uaLabel)).toEqual(['Chrome/macOS', 'Safari/iOS', 'Firefox/Windows', 'Edge/Windows', 'Chrome/Android', 'bot', 'unknown browser'])
    expect([
      placeLabel({ city: 'Jersey City', regionCode: 'NJ', country: 'US' }),
      placeLabel({ city: 'Paris', regionCode: 'IDF', country: 'FR' }),
      placeLabel({ country: 'DE' }),
      placeLabel(undefined),
    ]).toEqual(['Jersey City, NJ', 'Paris, FR', 'DE', null])
  })

  it('is one id all day for an address and browser, a new one the next day or browser, never the raw address', async () => {
    const secret = 'telemetry-test-secret-0123456789'
    const a = await visitorOf(req(CHROME_MAC), secret, DAY)
    const ids = [
      (await visitorOf(req(CHROME_MAC), secret, DAY + 3_600_000)).id,
      (await visitorOf(req(CHROME_MAC), secret, DAY + 86_400_000)).id,
      (await visitorOf(req('Mozilla/5.0 (Windows NT 10.0) Firefox/133.0'), secret, DAY)).id,
      (await visitorOf(req(CHROME_MAC, '198.51.100.7'), secret, DAY)).id,
      (await visitorOf(req(CHROME_MAC), 'another-secret-0123456789abcdef', DAY)).id,
    ]
    expect([a.name, ids.map(id => id === a.id)]).toEqual(['visitor · Jersey City, NJ · Chrome/macOS', [true, false, false, false, false]])
    expect(a.id).toMatch(/^visitor:[0-9a-f]{16}$/)
  })
})

describe('session log: on by default, throttled per client', () => {
  function routes(o: { onByDefault?: boolean; throttled?: boolean }) {
    const { db, raw } = testDbRaw(['session-log'])
    close.push(() => raw.close())
    return sessionLogRoutes({
      store: d1SessionLogStore(db),
      identify: async () => ({ email: null, via: 'public' }),
      requireAdmin: async () => ({ who: 'ops' }),
      ...(o.onByDefault ? { onByDefault: true } : {}),
      ...(o.throttled ? { throttle: async () => true } : {}),
    })
  }
  const get = async (h: ReturnType<typeof routes>, path = '') => (await h(new Request(`${ORIGIN}/api/session-log${path}`)))!.json() as Promise<Record<string, unknown>>
  const batch = { sid: 'tab-aaaaaa', pid: 'pid-111111', seq: 0, build: 'b1', events: [{ t: Date.now(), k: 'start', u: `${ORIGIN}/` }] }

  it('logs with no switch row and no end, until an admin turns it off', async () => {
    const on = routes({ onByDefault: true })
    const before = await get(on)
    const sw = await get(on, '/switch')
    await on(new Request(`${ORIGIN}/api/session-log/switch`, { method: 'PUT', body: JSON.stringify({ enabled: false }) }))
    const after = await get(on)
    expect([
      [before.enabled, before.until],
      [sw.enabled, sw.indefinite, sw.who],
      [after.enabled, after.reason],
      [(await get(routes({}))).enabled],
    ]).toEqual([[true, FOREVER_MS], [true, true, null], [false, 'off'], [false]])
  })

  it('refuses a throttled client before reading its batch', async () => {
    const r = (await routes({ onByDefault: true, throttled: true })(new Request(`${ORIGIN}/api/session-log`, { method: 'POST', body: JSON.stringify(batch) })))!
    expect([r.status, r.headers.get('retry-after'), await r.json()]).toEqual([429, '60', { error: 'too many batches from this client' }])
  })
})

describe('brokerAdmin', () => {
  const SECRET = 'admin-session-secret-0123456789'
  const opts = { issuer: 'https://login.example', clientId: 'site-telemetry', clientSecret: 'client-secret', secret: SECRET, emails: ['Ann@Site.example'], home: '/admin/telemetry' }

  it("starts at the broker with this site's client and callback", async () => {
    const on = brokerAdmin(opts)
    const start = (await on.fetch!(new Request(`${ORIGIN}/auth/oa?next=%2Fadmin%2Ftelemetry`)))!
    const to = new URL(start.headers.get('location')!)
    expect([
      start.status,
      `${to.origin}${to.pathname}`,
      [to.searchParams.get('client_id'), to.searchParams.get('redirect_uri')],
      await on.fetch!(new Request(`${ORIGIN}/nyc`)),
      on.signInUrl!('/admin/telemetry/errors'),
      on.problems,
    ]).toEqual([302, 'https://login.example/oidc/authorize', ['site-telemetry', `${ORIGIN}/auth/oa/callback`], null, '/auth/oa?next=%2Fadmin%2Ftelemetry%2Ferrors', undefined])
  })

  it('unconfigured (a Worker secret not yet set): admits nobody, 404s its routes, and says why, never throwing', async () => {
    const off = brokerAdmin({ ...opts, clientSecret: undefined, secret: '' })
    const refused = await off.requireAdmin(new Request(`${ORIGIN}/admin/telemetry`))
    expect([
      off.problems,
      brokerAdmin({ ...opts, emails: [' '] }).problems,
      [refused instanceof Response && refused.status, refused instanceof Response && await refused.json()],
      (await off.fetch!(new Request(`${ORIGIN}/auth/oa`)))!.status,
      await off.fetch!(new Request(`${ORIGIN}/nyc`)),
      off.signInUrl,
    ]).toEqual([
      ['admin sign-in is off: client secret, session secret unset'],
      ['admin sign-in is off: no admin emails'],
      [503, { error: 'admin sign-in is not configured' }],
      404, null, undefined,
    ])
  })

  it("admits a listed admin; anyone else's session (an admin since removed) reads as signed out", async () => {
    const { db, raw } = testDbRaw()
    close.push(() => raw.close())
    // The broker's callback mints only admins' sessions (the gate's policy); a gate with the same secret and cookie
    // that admits anyone stands in for a session minted before its address left the list.
    const minter = createGate({ store: d1GrantStore(db), secret: SECRET, cookieName: 'telemetry_admin', policy: async () => ['*'] })
    const as = async (email: string) => {
      const cookie = (await minter.signIn(email, new Request(ORIGIN)))!.cookie.split(';')[0]!
      return new Request(`${ORIGIN}/admin/telemetry`, { headers: { cookie } })
    }
    const access = brokerAdmin(opts)
    const answer = async (req: Request) => {
      const r = await access.requireAdmin(req)
      return r instanceof Response ? [r.status, await r.json()] : r
    }
    expect([
      await answer(await as('ann@site.example')),
      await answer(await as('bob@site.example')),
      await answer(new Request(`${ORIGIN}/admin/telemetry`)),
      await access.viewer!(await as('ann@site.example')),
      await access.viewer!(await as('bob@site.example')),
    ]).toEqual([{ who: 'ann@site.example' }, [401, { error: 'sign in' }], [401, { error: 'sign in' }], 'ann@site.example', null])
  })
})

describe('migrations/public-site', () => {
  const dir = (d: string) => fileURLToPath(new URL(`../migrations/${d}/`, import.meta.url).href)
  const sql = (d: string) => readdirSync(dir(d)).filter(f => f.endsWith('.sql')).sort().map(f => readFileSync(dir(d) + f, 'utf8'))

  it('is the session-log and activity tracks, in order and byte for byte, then its own rate table', () => {
    const own = sql('public-site')
    expect(own.slice(0, -1)).toEqual([...sql('session-log'), ...sql('activity')])
    expect(own.length).toBe(sql('session-log').length + sql('activity').length + 1)
  })
})

/** Each table row's cells as text. */
const cells = (html: string): string[][] =>
  [...html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(([, row]) =>
    [...row!.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(([, c]) => c!.replace(/<[^>]+>/g, '').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).trim()))
    .filter(r => r.length)

describe('publicSiteTelemetry', () => {
  const NOW = Date.UTC(2026, 11, 24, 15) // 10:00 EST
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW) })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

  const admin: AdminAccess = {
    requireAdmin: async req => (req.headers.get('x-admin') ? { who: 'ann@site.example' } : Response.json({ error: 'sign in' }, { status: 401 })),
    signInUrl: next => `/auth/oa?next=${encodeURIComponent(next)}`,
  }
  function setup(o: { throttle?: { perMinute: number }; slackToken?: string; admin?: AdminAccess } = {}) {
    const { db, raw } = testDbRaw(['public-site'], { core: false })
    close.push(() => raw.close())
    const slack = fakeSlack()
    vi.stubGlobal('fetch', slack.fetch)
    const t = publicSiteTelemetry({
      db, origin: ORIGIN, secret: 'telemetry-test-secret-0123456789', admin: o.admin ?? admin,
      slack: { token: o.slackToken ?? 'fake-test-token', channel: 'C1' },
      ...(o.throttle ? { throttle: o.throttle } : {}),
    })
    const post = (events: unknown[], seq = 0, base = ORIGIN) => {
      const r = new Request(`${base}/api/session-log`, {
        method: 'POST', body: JSON.stringify({ sid: 'tab-aaaaaa', pid: 'pid-111111', seq, build: 'b1', events }),
        headers: { 'user-agent': CHROME_MAC, 'cf-connecting-ip': '203.0.113.5' },
      })
      Object.defineProperty(r, 'cf', { value: { city: 'Jersey City', regionCode: 'NJ', country: 'US' } })
      return t.fetch(r)
    }
    const page = async (path: string, signedIn = true) => (await t.fetch(new Request(`${ORIGIN}${path}`, { headers: signedIn ? { 'x-admin': '1' } : {} })))!
    return { t, slack, post, page, raw }
  }
  const ERROR = { t: NOW + 1, k: 'error', msg: 'TypeError: x is undefined', st: 'TypeError: x is undefined\n    at Xe (https://site.example/assets/index-DLIQzlIj.js:1:2345)' }

  it("posts an anonymous visit's thread, and shows it, and its error, on the admin pages", async () => {
    const s = setup()
    const config = await (await s.t.fetch(new Request(`${ORIGIN}/api/session-log`)))!.json() as { enabled: boolean }
    const stored = await s.post([{ t: NOW, k: 'start', u: `${ORIGIN}/nyc` }, ERROR])
    const burst = (s.raw.prepare('SELECT id FROM activity_bursts').get() as { id: string }).id
    const tag = sessionTag('tab-aaaaaa')
    expect([config.enabled, stored?.status, s.t.problems, s.slack.posts()]).toEqual([true, 204, [], [
      `*visitor · Jersey City, NJ · Chrome/macOS* (public) · 1 page load · 1 error · 2026-12-24 10:00 EST · <${ORIGIN}/admin/telemetry/bursts/${burst}|activity>`,
      `Pages: <${ORIGIN}/nyc|/nyc>\nSession: <${ORIGIN}/admin/telemetry/sessions/tab-aaaaaa|${tag}>`,
      `*1 error*\n• ${tag} <${ORIGIN}/admin/telemetry/sessions/tab-aaaaaa|10:00> TypeError: x is undefined`,
    ]])
    const signedOut = await s.page('/admin/telemetry', false)
    const refused = await s.page('/admin/telemetry?error=oa:not-allowed', false)
    const visits = await s.page('/admin/telemetry')
    const errors = await s.page('/admin/telemetry/errors')
    expect([
      [signedOut.status, signedOut.headers.get('location')],
      [refused.status, [...(await refused.text()).matchAll(/<p[^>]*>(.*?)<\/p>/g)].map(m => m[1])],
      [visits.status, cells(await visits.text())],
      [errors.status, cells(await errors.text())],
    ]).toEqual([
      [302, '/auth/oa?next=%2Fadmin%2Ftelemetry'],
      [401, ['Sign-in failed: <code>oa:not-allowed</code>', '<a href="/auth/oa?next=%2Fadmin%2Ftelemetry">Try again</a>']],
      [200, [['2026-12-24 10:00 EST', 'visitor · Jersey City, NJ · Chrome/macOS', '1 page', '1 error', '']]],
      [200, [['TypeError: x is undefined', '1', '1', '2026-12-24 10:00 EST']]],
    ])
  })

  it("leaves the site's own paths alone, throttles a client, and keeps visits unposted on a bad Slack config", async () => {
    const s = setup({ throttle: { perMinute: 2 } })
    const statuses = [(await s.post([ERROR], 0))?.status, (await s.post([ERROR], 1))?.status, (await s.post([ERROR], 2))?.status]
    const bad = setup({ slackToken: '', admin: brokerAdmin({ issuer: 'https://login.example', clientId: 'site-telemetry', clientSecret: undefined, secret: undefined, emails: ['ann@site.example'], home: '/admin/telemetry' }) })
    // Under `wrangler dev` the request is http://: the configured origin still names the burst.
    await bad.post([ERROR], 0, ORIGIN.replace('https:', 'http:'))
    const page = await bad.page('/admin/telemetry', false)
    expect([
      await s.t.fetch(new Request(`${ORIGIN}/nyc`)),
      statuses,
      bad.t.problems,
      bad.slack.calls,
      bad.raw.prepare('SELECT origin FROM activity_bursts').all(),
      [page.status, cells(await page.text()), (await bad.page('/admin/telemetry', false).then(r => r.text())).match(/<h1>(.*?)<\/h1>/)?.[1]],
    ]).toEqual([
      null,
      [204, 204, 429],
      ['admin sign-in is off: client secret, session secret unset', 'the Slack token is empty: visits are kept, not posted'],
      [],
      [{ origin: ORIGIN }],
      [503, [], 'Not available'],
    ])
  })
})
