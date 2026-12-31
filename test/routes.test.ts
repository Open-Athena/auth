import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { d1Allowlist, d1AuditQuery, d1AuditSink, d1GrantStore, d1RequestStore } from '../src/adapters/d1.js'
import { createGate } from '../src/core/gate.js'
import { adminPolicy, anyEmailPolicy, firstMatch } from '../src/core/policy.js'
import { authRoutes } from '../src/core/routes.js'
import type { Auth } from '../src/core/types.js'
import { hashIp } from '../src/core/tokens.js'
import { bytesToDataUri, gravatarUrl } from '../src/core/avatar.js'
import { type MemoryAssetStore, memoryAssetStore } from '../src/testing/index.js'
import { testDb } from './d1-shim.js'

const SECRET = 'test-secret-0123456789abcdef'
const NOW = Date.parse('2026-08-16T00:00:00Z')

let db: D1Database
let gate: ReturnType<typeof createGate>
let handle: ReturnType<typeof authRoutes>

const url = (path: string) => `https://x.test/api/auth${path}`

const call = async (path: string, init: RequestInit = {}, cookie?: string) => {
  const headers = new Headers(init.headers)
  if (cookie) headers.set('Cookie', cookie)
  if (init.body) headers.set('content-type', 'application/json')
  const res = await handle(new Request(url(path), { ...init, headers }))
  if (!res) throw new Error(`route not handled: ${path}`)
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null, setCookie: res.headers.get('set-cookie') }
}

const post = (path: string, data: unknown, cookie?: string) =>
  call(path, { method: 'POST', body: JSON.stringify(data) }, cookie)

/** `name=value` out of a Set-Cookie string. */
const pair = (setCookie: string) => setCookie.split(';')[0]!

/** Sign in as an admin and return the cookie to send on later calls. */
const asAdmin = async (email = 'boss@openathena.ai') => {
  const res = await gate.signIn(email, new Request('https://x.test/'), NOW)
  return pair(res!.cookie)
}

// Sessions are signed at NOW but `gate.authenticate` verifies against the wall
// clock; without pinning the clock the default 30-day session TTL makes every
// `asAdmin()` cookie expire 30 days after NOW and the suite starts 401ing on a
// fixed calendar date. Fake only `Date` (leave real timers) so signing and
// verification share one instant.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  db = testDb()
  gate = createGate({
    store: d1GrantStore(db),
    requests: d1RequestStore(db),
    audit: d1AuditSink(db),
    secret: SECRET,
    adminEmails: ['boss@openathena.ai'],
    approvalGrant: { scopes: ['reports'] },
  })
  handle = authRoutes(gate, { audit: d1AuditQuery(db) })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('mounting', () => {
  it('ignores paths it does not own, so an app can fall through', async () => {
    expect(await handle(new Request('https://x.test/api/data'))).toBe(null)
    expect(await handle(new Request('https://x.test/api/authorize'))).toBe(null)
  })

  it('404s an unknown path under its own prefix', async () => {
    expect((await call('/nope')).status).toBe(404)
  })

  it('honours a custom basePath', async () => {
    const mounted = authRoutes(gate, { basePath: '/gate' })
    expect(await mounted(new Request(url('/whoami')))).toBe(null)
    expect((await mounted(new Request('https://x.test/gate/whoami')))!.status).toBe(401)
  })
})

describe('whoami', () => {
  it('401s anonymously and reflects the identity once signed in', async () => {
    expect(await call('/whoami')).toEqual({ status: 401, body: { error: 'unauthenticated', reason: null }, setCookie: null })
    const cookie = await asAdmin()
    expect(await call('/whoami', {}, cookie)).toMatchObject({
      status: 200,
      body: { kind: 'sso', email: 'boss@openathena.ai', admin: true, scopes: ['*'], subject: null },
    })
  })

  describe('a dead session cookie', () => {
    const EXPIRED = '__Host-oa_auth=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0'

    it('is cleared when a revoked grant is behind it', async () => {
      const admin = await asAdmin()
      const minted = await post('/grants', { name: 'Bob', scopes: ['reports'] }, admin)
      const session = pair((await post('/exchange', { token: minted.body.token })).setCookie!)
      expect((await call('/whoami', {}, session)).status).toBe(200)
      await post(`/grants/${minted.body.grant.id}/revoke`, {}, admin)
      expect(await call('/whoami', {}, session)).toEqual({ status: 401, body: { error: 'unauthenticated', reason: 'revoked' }, setCookie: EXPIRED })
    })

    it('is cleared when the session itself has expired', async () => {
      const cookie = await asAdmin()
      vi.setSystemTime(NOW + 31 * 24 * 3600 * 1000)
      expect(await call('/whoami', {}, cookie)).toEqual({ status: 401, body: { error: 'unauthenticated', reason: 'expired' }, setCookie: EXPIRED })
    })

    it('is not touched when no cookie was sent, or when a bad ?key= failed beside a live cookie', async () => {
      expect(await call('/whoami')).toEqual({ status: 401, body: { error: 'unauthenticated', reason: null }, setCookie: null })
      const cookie = await asAdmin()
      expect(await call('/whoami?key=bogus', {}, cookie)).toEqual({ status: 401, body: { error: 'unauthenticated', reason: 'invalid' }, setCookie: null })
      expect((await call('/whoami', {}, cookie)).status).toBe(200)
    })
  })
})

describe("a link's memo", () => {
  const MEMO = 'candidate, weak on X'
  const identity = (id: string, subject: { name: string } | null) => ({
    kind: 'grant',
    id,
    subject,
    email: null,
    scopes: ['reports'],
    admin: false,
    expiresAt: null,
  })

  it.each([
    ['with a subject name', 'Bob', { name: 'Bob' }],
    ['without one', undefined, null],
  ])('never reaches the link session, %s', async (_, subjectName, subject) => {
    const admin = await asAdmin()
    const minted = await post('/grants', { name: MEMO, subjectName, scopes: ['reports'], avatar: null }, admin)
    const id: string = minted.body.grant.id
    const exchanged = await post('/exchange', { token: minted.body.token })
    expect(exchanged.body).toEqual(identity(id, subject))
    const session = pair(exchanged.setCookie!)
    expect((await call('/whoami', {}, session)).body).toEqual(identity(id, subject))
  })

  it('stays on the admin routes', async () => {
    const admin = await asAdmin()
    const minted = await post('/grants', { name: MEMO, subjectName: 'Bob', scopes: ['reports'], avatar: null }, admin)
    expect(minted.body.grant.name).toBe(MEMO)
    const listed = (await call('/grants', {}, admin)).body.grants
    expect(listed.map((g: { id: string; name: string | null }) => [g.id, g.name])).toEqual([[minted.body.grant.id, MEMO]])
  })
})

describe('service and anonymous links', () => {
  const patch = (id: string, data: unknown, cookie: string) => call(`/grants/${id}`, { method: 'PATCH', body: JSON.stringify(data) }, cookie)
  const flags = (g: { service: boolean; anon: boolean }) => [g.service, g.anon]
  /** Grants minted in one second list in no particular order. */
  const byId = (rows: unknown[][]) => [...rows].sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  const updates = (id: string) =>
    db.prepare("SELECT reason FROM access_log WHERE grant_id = ? AND event = 'update' ORDER BY id").bind(id).all<{ reason: string }>()
      .then(r => r.results.map(row => row.reason))

  it('mints either flag, defaulting off, and lets staff change both later, logging each change', async () => {
    const admin = await asAdmin()
    const plain = (await post('/grants', { scopes: ['reports'], avatar: null }, admin)).body.grant
    const job = (await post('/grants', { scopes: ['reports'], service: true, avatar: null }, admin)).body.grant
    const anon = (await post('/grants', { scopes: ['reports'], anon: true, subjectName: 'Bob', avatar: null }, admin)).body.grant
    expect([flags(plain), flags(job), flags(anon)]).toEqual([[false, false], [true, false], [false, true]])
    expect(flags((await patch(plain.id, { service: true }, admin)).body.grant)).toEqual([true, false])
    expect(flags((await patch(plain.id, { service: false, anon: true }, admin)).body.grant)).toEqual([false, true])
    expect(await updates(plain.id)).toEqual(['service', 'anon,service'])
    const listed = (await call('/grants', {}, admin)).body.grants.map((g: { id: string; service: boolean; anon: boolean }) => [g.id, ...flags(g)])
    expect(byId(listed)).toEqual(byId([
      [anon.id, false, true],
      [job.id, true, false],
      [plain.id, false, true],
    ]))
  })

  it('refuses a service link bound to an email, at mint and on either edit, and changes nothing', async () => {
    const admin = await asAdmin()
    const minted = await post('/grants', { scopes: ['reports'], service: true, email: 'bob@example.com', avatar: null }, admin)
    const job = (await post('/grants', { scopes: ['reports'], service: true, avatar: null }, admin)).body.grant
    const bound = (await post('/grants', { scopes: ['reports'], email: 'bob@example.com', avatar: null }, admin)).body.grant
    const refused = { status: 400, body: { error: 'service links cannot have an email' } }
    const shape = ({ status, body }: { status: number; body: unknown }) => ({ status, body })
    expect([
      shape(minted),
      shape(await patch(job.id, { email: 'bob@example.com' }, admin)),
      shape(await patch(bound.id, { service: true }, admin)),
    ]).toEqual([refused, refused, refused])
    const listed = (await call('/grants', {}, admin)).body.grants.map((g: { id: string; email: string | null; service: boolean }) => [g.id, g.email, g.service])
    expect(byId(listed)).toEqual(byId([
      [bound.id, 'bob@example.com', false],
      [job.id, null, true],
    ]))
    expect([await updates(job.id), await updates(bound.id)]).toEqual([[], []])
  })

  it("hides an anonymous link's subject and email from its holder, but not from staff", async () => {
    const admin = await asAdmin()
    const minted = await post('/grants', { scopes: ['reports'], anon: true, subjectName: 'Bob Secret', email: 'bob@example.com', avatar: null }, admin)
    const id: string = minted.body.grant.id
    const holder = { kind: 'grant', id, subject: null, email: null, scopes: ['reports'], admin: false, expiresAt: null, anon: true }
    const exchanged = await post('/exchange', { token: minted.body.token })
    expect(exchanged.body).toEqual(holder)
    expect((await call('/whoami', {}, pair(exchanged.setCookie!))).body).toEqual(holder)
    expect(minted.body.grant.subject).toEqual({ name: 'Bob Secret' })
    expect(minted.body.grant.email).toBe('bob@example.com')
  })
})

describe('exchange', () => {
  it('trades a token for a session cookie', async () => {
    const cookie = await asAdmin()
    const minted = await post('/grants', { name: 'Bob', scopes: ['reports'] }, cookie)
    const res = await post('/exchange', { token: minted.body.token })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      kind: 'grant',
      // The grant id is returned to the recipient: it names the session they
      // are in, and it isn't the secret — the token is.
      id: minted.body.grant.id,
      subject: null,
      email: null,
      scopes: ['reports'],
      admin: false,
      expiresAt: null,
    })
    expect(res.setCookie).toMatch(/^__Host-oa_auth=[\w-]+\.[\w-]+; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=2592000$/)
  })

  it('reports why a bad link failed without minting anything', async () => {
    expect(await post('/exchange', { token: 'nope' })).toMatchObject({
      status: 401,
      body: { error: 'invalid link', reason: 'bad-token' },
      setCookie: null,
    })
    expect(await post('/exchange', {})).toMatchObject({ status: 400, body: { error: 'token required' } })
  })
})

describe('admin routes', () => {
  it('401 anonymously, 403 for a non-admin identity', async () => {
    expect((await call('/grants')).status).toBe(401)

    const g = createGate({ store: d1GrantStore(db), secret: SECRET, policy: anyEmailPolicy(['read']) })
    const nonAdmin = authRoutes(g, {})
    const signedIn = await g.signIn('nobody@example.com', new Request('https://x.test/'), NOW)
    const res = await nonAdmin(new Request(url('/grants'), { headers: { Cookie: pair(signedIn!.cookie) } }))
    expect(res!.status).toBe(403)
  })

  it('mints, lists, and revokes a grant', async () => {
    const cookie = await asAdmin()
    const minted = await post('/grants', { name: 'Bob Smith', scopes: ['reports'], maxRedeems: 3 }, cookie)
    expect(minted.status).toBe(200)
    expect(minted.body.token).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(minted.body.grant).toMatchObject({ name: 'Bob Smith', scopes: ['reports'], maxRedeems: 3, redeems: 0 })

    const listed = await call('/grants', {}, cookie)
    expect(listed.body.grants.map((x: { id: string }) => x.id)).toEqual([minted.body.grant.id])

    expect(await post(`/grants/${minted.body.grant.id}/revoke`, {}, cookie)).toMatchObject({ body: { ok: true } })
    // A revoked grant stays in the ledger; `?active=1` is what hides it.
    const [row] = (await call('/grants', {}, cookie)).body.grants as { id: string; revokedAt: number }[]
    const nowS = Math.floor(Date.now() / 1000)
    expect([row!.id, nowS - row!.revokedAt < 10]).toEqual([minted.body.grant.id, true])
    expect((await call('/grants?active=1', {}, cookie)).body.grants).toEqual([])
  })

  it('requires scopes to mint', async () => {
    const cookie = await asAdmin()
    expect(await post('/grants', { name: 'Bob' }, cookie)).toMatchObject({ status: 400, body: { error: 'scopes required' } })
  })
})

describe('mint route: the person on the link', () => {
  /** A real 1×1 PNG: copies are sniffed, so a few magic bytes won't pass. */
  const PNG = Uint8Array.from(
    atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='),
    c => c.charCodeAt(0),
  )
  const PNG_URI = bytesToDataUri('image/png', PNG)
  const BOB_GH = 'https://github.com/bob.png?size=128'

  /** The gate's outbound fetch: a table of image URLs; everything else 404s. */
  let calls: string[]
  const net = (images: Record<string, Uint8Array | { type: string; body: string }>) =>
    (async (input: RequestInfo | URL) => {
      const u = String(input)
      calls.push(u)
      const hit = images[u]
      if (!hit) return new Response(null, { status: 404 })
      return hit instanceof Uint8Array
        ? new Response(hit, { headers: { 'content-type': 'image/png' } })
        : new Response(hit.body, { headers: { 'content-type': hit.type } })
    }) as typeof globalThis.fetch

  /** Rebuild the module gate with an outbound fetch, and optionally an asset store. */
  const withNet = (images: Record<string, Uint8Array | { type: string; body: string }>, assets?: MemoryAssetStore) => {
    calls = []
    gate = createGate({
      store: d1GrantStore(db),
      audit: d1AuditSink(db),
      secret: SECRET,
      adminEmails: ['boss@openathena.ai'],
      fetch: net(images),
      ...(assets ? { assets } : {}),
    })
    handle = authRoutes(gate, { audit: d1AuditQuery(db) })
  }

  it("stores the recipient's name, and a copy of their face rather than a link to it", async () => {
    withNet({ [BOB_GH]: PNG })
    const cookie = await asAdmin()
    const minted = await post(
      '/grants',
      { name: 'Q3 packet', scopes: ['reports'], subjectName: 'Bob Smith', avatar: 'https://github.com/bob' },
      cookie,
    )
    // `name` stays the link's admin-side label; the person is `subject.name`.
    expect([minted.body.grant.name, minted.body.grant.subject]).toEqual(['Q3 packet', { name: 'Bob Smith', avatar: PNG_URI }])
    expect(calls).toEqual([BOB_GH])
  })

  it('keeps the bytes in the asset store when one is bound, and serves them from its own origin', async () => {
    const assets = memoryAssetStore()
    withNet({ [BOB_GH]: PNG }, assets)
    const cookie = await asAdmin()
    const minted = await post('/grants', { scopes: ['reports'], subjectName: 'Bob', avatar: 'bob' }, cookie)
    const [id] = [...assets.rows.keys()]
    const served = `/api/auth/avatar/${id}`
    expect(minted.body.grant.subject).toEqual({ name: 'Bob', avatar: served })

    // The recipient sees the same first-party path…
    const session = pair((await post('/exchange', { token: minted.body.token })).setCookie!)
    expect((await call('/whoami', {}, session)).body.subject).toEqual({ name: 'Bob', avatar: served })

    // …and only a session can load it.
    const get = async (c?: string) => {
      const res = (await handle(new Request(url(`/avatar/${id}`), c ? { headers: { Cookie: c } } : {})))!
      return { status: res.status, type: res.headers.get('content-type'), bytes: new Uint8Array(await res.arrayBuffer()) }
    }
    expect(await get(session)).toEqual({ status: 200, type: 'image/png', bytes: PNG })
    expect((await get()).status).toBe(401)
  })

  it('refuses a face it cannot copy with a reason, and mints nothing', async () => {
    withNet({ 'https://cdn.test/page': { type: 'text/html', body: '<html>' } })
    const cookie = await asAdmin()
    const results = []
    for (const avatar of ['https://www.linkedin.com/in/bob/', 'https://cdn.test/page', 'http://cdn.test/bob.png', 'https://cdn.test/gone.png']) {
      results.push(await post('/grants', { scopes: ['reports'], subjectName: 'Bob', avatar }, cookie))
    }
    expect(results.map(r => [r.status, r.body.detail])).toEqual([
      [400, 'LinkedIn has no public way to fetch a profile photo; open it, copy the image address (or save it and upload), and use that'],
      [400, 'cdn.test is a web page with no usable icon; copy an image address instead (or save one and upload)'],
      [400, 'only https: URLs are fetched'],
      [400, 'fetching the image failed (HTTP 404)'],
    ])
    expect((await call('/grants', {}, cookie)).body.grants).toEqual([])
  })

  it("falls back to the recipient's Gravatar, unless told `avatar: null`", async () => {
    const grav = await gravatarUrl('bob@example.com')
    withNet({ [grav]: PNG })
    const cookie = await asAdmin()
    const implicit = await post('/grants', { scopes: ['reports'], email: 'bob@example.com' }, cookie)
    const none = await post('/grants', { scopes: ['reports'], email: 'bob@example.com', avatar: null }, cookie)
    const noGravatar = await post('/grants', { scopes: ['reports'], email: 'ann@example.com' }, cookie)
    expect([implicit.body.grant.subject, none.body.grant.subject, noGravatar.body.grant.subject]).toEqual([
      { avatar: PNG_URI },
      null,
      null,
    ])
    expect(calls).toEqual([grav, await gravatarUrl('ann@example.com')])
  })

  it('previews a face as a data: URI the mint can take straight back', async () => {
    withNet({ [BOB_GH]: PNG })
    const cookie = await asAdmin()
    const preview = await post('/avatar', { ref: '@bob' }, cookie)
    expect(preview).toMatchObject({ status: 200, body: { avatar: PNG_URI, source: 'github' } })
    const minted = await post('/grants', { scopes: ['reports'], avatar: preview.body.avatar }, cookie)
    expect(minted.body.grant.subject).toEqual({ avatar: PNG_URI })
    // The handed-back data: URI is re-validated, not re-fetched.
    expect(calls).toEqual([BOB_GH])
    expect(await post('/avatar', { ref: 'https://x.com/bob' }, cookie)).toMatchObject({
      status: 400,
      body: { error: 'invalid avatar' },
    })
  })

  it('previews an SVG for the browser to draw, but never stores one', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 1"><rect width="2" height="1"/></svg>'
    withNet({ 'https://site.test/logo.svg': { type: 'image/svg+xml', body: svg } })
    const cookie = await asAdmin()
    const preview = await post('/avatar', { ref: 'https://site.test/logo.svg' }, cookie)
    expect([preview.status, preview.body]).toEqual([200, { avatar: `data:image/svg+xml;base64,${btoa(svg)}`, source: 'url' }])
    const minted = [
      await post('/grants', { scopes: ['reports'], avatar: 'https://site.test/logo.svg' }, cookie),
      await post('/grants', { scopes: ['reports'], avatar: preview.body.avatar }, cookie),
    ]
    expect(minted.map(r => [r.status, r.body.detail])).toEqual([
      [400, 'not a supported image (png, jpeg, webp, or gif)'],
      [400, 'not a supported image (png, jpeg, webp, or gif)'],
    ])
  })

  const patch = (id: string, data: unknown, cookie: string) =>
    call(`/grants/${id}`, { method: 'PATCH', body: JSON.stringify(data) }, cookie)

  it("edits the holder's name and face after minting, and the holder sees it on their next request", async () => {
    withNet({ [BOB_GH]: PNG })
    const cookie = await asAdmin()
    const minted = await post('/grants', { name: 'Loom Bot', scopes: ['reports'], avatar: null }, cookie)
    const { id } = minted.body.grant
    const holder = pair((await post('/exchange', { token: minted.body.token })).setCookie!)
    expect((await call('/whoami', {}, holder)).body.subject).toBeNull()

    const edited = await patch(id, { subjectName: '  Loom Bot ', avatar: 'bob' }, cookie)
    expect([edited.status, edited.body.grant.name, edited.body.grant.subject]).toEqual([
      200,
      'Loom Bot',
      { name: 'Loom Bot', avatar: PNG_URI },
    ])
    // No re-exchange: a grant session re-reads its grant.
    expect((await call('/whoami', {}, holder)).body.subject).toEqual({ name: 'Loom Bot', avatar: PNG_URI })

    // Each field is independent: renaming keeps the face; clearing the face keeps the name.
    expect((await patch(id, { subjectName: 'Loom' }, cookie)).body.grant.subject).toEqual({ name: 'Loom', avatar: PNG_URI })
    expect((await patch(id, { avatar: null }, cookie)).body.grant.subject).toEqual({ name: 'Loom' })
    expect((await patch(id, { subjectName: '' }, cookie)).body.grant.subject).toBeNull()
    expect(calls).toEqual([BOB_GH])
  })

  it('refuses a replacement face it cannot copy, leaving the old one (and its stored bytes) in place', async () => {
    const GIF = Uint8Array.from(atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'), c => c.charCodeAt(0))
    const assets = memoryAssetStore()
    withNet({ [BOB_GH]: PNG, 'https://cdn.test/ann.gif': GIF }, assets)
    const cookie = await asAdmin()
    const minted = await post('/grants', { scopes: ['reports'], subjectName: 'Bob', avatar: 'bob' }, cookie)
    const { id } = minted.body.grant
    const [bob] = [...assets.rows.keys()]

    const refused = await patch(id, { subjectName: 'Ann', avatar: 'https://www.linkedin.com/in/ann/' }, cookie)
    expect([refused.status, refused.body.detail]).toEqual([
      400,
      'LinkedIn has no public way to fetch a profile photo; open it, copy the image address (or save it and upload), and use that',
    ])
    const [unchanged] = (await call('/grants', {}, cookie)).body.grants
    expect([unchanged.subject, [...assets.rows.keys()]]).toEqual([{ name: 'Bob', avatar: `/api/auth/avatar/${bob}` }, [bob]])

    // A replacement that does copy drops the old bytes.
    const replaced = await patch(id, { avatar: 'https://cdn.test/ann.gif' }, cookie)
    const [ann] = [...assets.rows.keys()]
    expect([replaced.body.grant.subject, [...assets.rows.keys()], ann === bob]).toEqual([
      { name: 'Bob', avatar: `/api/auth/avatar/${ann}` },
      [ann],
      false,
    ])
  })

  it('never lets an anonymous caller or a share-link visitor make it fetch anything', async () => {
    withNet({ [BOB_GH]: PNG })
    const cookie = await asAdmin()
    const minted = await post('/grants', { scopes: ['reports'], avatar: null }, cookie)
    const visitor = pair((await post('/exchange', { token: minted.body.token })).setCookie!)
    expect([(await post('/avatar', { ref: 'bob' })).status, (await post('/avatar', { ref: 'bob' }, visitor)).status]).toEqual([
      401, 403,
    ])
    expect(calls).toEqual([])
  })
})

describe('request-access route', () => {
  it('accepts a submission but never echoes the id back to a stranger', async () => {
    const res = await post('/request', { email: 'bob@example.com', note: 'donor' })
    expect(res).toMatchObject({ status: 200, body: { status: 'pending' } })
    expect(Object.keys(res.body)).toEqual(['status'])
    expect((await gate.listRequests()).map(r => r.email)).toEqual(['bob@example.com'])
  })

  it('takes the name from the form as the subject, and drops everything else the body carries', async () => {
    await post('/request', {
      email: 'bob@example.com',
      name: 'Bob Smith',
      // Neither of these is a field the form offers, and neither may reach an
      // admin's screen: `avatar` would render as <img src> on the request table.
      avatar: 'https://evil.test/pixel.gif',
      admin: true,
    })
    expect((await gate.listRequests()).map(r => [r.email, r.name, r.subject])).toEqual([
      ['bob@example.com', 'Bob Smith', { name: 'Bob Smith' }],
    ])
  })

  it('swallows a honeypot submission silently, storing nothing', async () => {
    expect(await post('/request', { email: 'bot@example.com', website: 'http://spam' })).toMatchObject({
      status: 200,
      body: { status: 'pending' },
    })
    expect(await gate.listRequests()).toEqual([])
  })

  it('reports invalid addresses and rate limits with usable status codes', async () => {
    expect((await post('/request', { email: 'nope' })).status).toBe(400)
    expect((await post('/request', {})).status).toBe(400)
  })

  it('approves through to a working link', async () => {
    const cookie = await asAdmin()
    await post('/request', { email: 'bob@example.com' })
    const pending = await call('/requests?status=pending', {}, cookie)
    expect(pending.body.requests.map((r: { email: string }) => r.email)).toEqual(['bob@example.com'])

    const approved = await post(`/requests/${pending.body.requests[0].id}/approve`, {}, cookie)
    expect(approved.body.grant).toMatchObject({ email: 'bob@example.com', scopes: ['reports'] })
    expect((await post('/exchange', { token: approved.body.token })).status).toBe(200)

    expect((await call('/requests?status=pending', {}, cookie)).body.requests).toEqual([])
  })

  it('404s approving or denying an unknown request', async () => {
    const cookie = await asAdmin()
    expect((await post('/requests/nope/approve', {}, cookie)).status).toBe(404)
    expect((await post('/requests/nope/deny', {}, cookie)).status).toBe(404)
  })
})

describe('logout', () => {
  it('clears the cookie', async () => {
    const cookie = await asAdmin()
    const res = await post('/logout', {}, cookie)
    expect(res.body).toEqual({ ok: true })
    expect(res.setCookie).toBe('__Host-oa_auth=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0')
  })
})

describe('per-creator sandboxing', () => {
  /** Two visitors, each admin of their own links — the demo's shape. */
  const sandboxed = () => {
    const g = createGate({
      store: d1GrantStore(db),
      audit: d1AuditSink(db),
      secret: SECRET,
      policy: firstMatch(adminPolicy(['boss@openathena.ai']), anyEmailPolicy(['*'])),
    })
    return {
      gate: g,
      handle: authRoutes(g, {
        audit: d1AuditQuery(db),
        creatorOf: a => (a.kind === 'sso' ? a.email : 'anon'),
        scopeToCreator: (a: Auth) => (a.kind === 'sso' ? a.email : undefined),
      }),
    }
  }

  const as = async (g: ReturnType<typeof createGate>, email: string) =>
    pair((await g.signIn(email, new Request('https://x.test/'), NOW))!.cookie)

  it('shows each visitor only their own grants', async () => {
    const { gate: g, handle: h } = sandboxed()
    const [alice, bob] = await Promise.all([as(g, 'alice@demo.test'), as(g, 'bob@demo.test')])
    const mint = (cookie: string, name: string) =>
      h(new Request(url('/grants'), { method: 'POST', headers: { Cookie: cookie }, body: JSON.stringify({ name, scopes: ['x'] }) }))

    await mint(alice, 'alice-link')
    await mint(bob, 'bob-link')

    const list = async (cookie: string) => {
      const res = await h(new Request(url('/grants'), { headers: { Cookie: cookie } }))
      return (await res!.json<{ grants: { name: string }[] }>()).grants.map(x => x.name)
    }
    expect(await list(alice)).toEqual(['alice-link'])
    expect(await list(bob)).toEqual(['bob-link'])
  })

  it("404s (not 403s) revoking someone else's grant, so ids stay unconfirmed", async () => {
    const { gate: g, handle: h } = sandboxed()
    const [alice, bob] = await Promise.all([as(g, 'alice@demo.test'), as(g, 'bob@demo.test')])
    const minted = await h(
      new Request(url('/grants'), { method: 'POST', headers: { Cookie: alice }, body: JSON.stringify({ name: 'a', scopes: ['x'] }) }),
    )
    const { grant } = await minted!.json<{ grant: { id: string } }>()

    const byBob = await h(new Request(url(`/grants/${grant.id}/revoke`), { method: 'POST', headers: { Cookie: bob } }))
    expect(byBob!.status).toBe(404)
    expect((await g.list()).map(x => x.revokedAt)).toEqual([null])

    const byAlice = await h(new Request(url(`/grants/${grant.id}/revoke`), { method: 'POST', headers: { Cookie: alice } }))
    expect(byAlice!.status).toBe(200)
  })

  it('rotate is admin+owner-gated and re-keys the caller’s own grant, returning the token once', async () => {
    const { gate: g, handle: h } = sandboxed()
    const [alice, bob] = await Promise.all([as(g, 'alice@demo.test'), as(g, 'bob@demo.test')])
    const minted = await h(
      new Request(url('/grants'), { method: 'POST', headers: { Cookie: alice }, body: JSON.stringify({ name: 'a', scopes: ['x'] }) }),
    )
    const { grant, token } = await minted!.json<{ grant: { id: string }; token: string }>()

    // Anonymous → 401; someone else's grant → 404 (id stays unconfirmed).
    expect((await h(new Request(url(`/grants/${grant.id}/rotate`), { method: 'POST' })))!.status).toBe(401)
    expect((await h(new Request(url(`/grants/${grant.id}/rotate`), { method: 'POST', headers: { Cookie: bob } })))!.status).toBe(404)

    // The owner re-keys: 200, a fresh token, same id.
    const res = await h(new Request(url(`/grants/${grant.id}/rotate`), { method: 'POST', headers: { Cookie: alice } }))
    expect(res!.status).toBe(200)
    const rekeyed = await res!.json<{ id: string; token: string }>()
    expect(rekeyed.id).toBe(grant.id)
    expect(rekeyed.token).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(rekeyed.token).not.toBe(token)
  })
})

describe('access log routes', () => {
  it('501s when no audit query is wired', async () => {
    const bare = authRoutes(gate, {})
    const cookie = await asAdmin()
    const res = await bare(new Request(url('/log'), { headers: { Cookie: cookie } }))
    expect(res!.status).toBe(501)
  })

  it("returns each row's client: browser, hashed address, and where Cloudflare places it", async () => {
    const cookie = await asAdmin()
    const minted = await post('/grants', { name: 'Bob', scopes: ['reports'] }, cookie)
    const id: string = minted.body.grant.id
    const exchange = (headers: Record<string, string>, cf?: object) => {
      const req = new Request(url('/exchange'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ token: minted.body.token }),
      })
      return handle(cf ? Object.assign(req, { cf }) : req)
    }
    await exchange(
      {
        'CF-Connecting-IP': '203.0.113.7',
        'CF-IPCountry': 'US',
        'User-Agent': 'Mozilla/5.0 (Macintosh) Chrome/141',
        Referer: 'https://mail.example.com/',
      },
      { city: 'Brooklyn', region: 'New York', asOrganization: 'Comcast', colo: 'EWR' },
    )
    // Off Cloudflare (or a client it can't place): no `cf`, so no location.
    await exchange({ 'User-Agent': 'curl/8.7' })

    const log = await call(`/log?grant=${id}`, {}, cookie)
    const client = ({ event, country, city, region, asOrg, ua, ipHash, referer }: Record<string, unknown>) => ({
      event,
      country,
      city,
      region,
      asOrg,
      ua,
      ipHash,
      referer,
    })
    expect(log.body.events.map(client)).toEqual([
      { event: 'redeem', country: null, city: null, region: null, asOrg: null, ua: 'curl/8.7', ipHash: null, referer: null },
      {
        event: 'redeem',
        country: 'US',
        city: 'Brooklyn',
        region: 'New York',
        asOrg: 'Comcast',
        ua: 'Mozilla/5.0 (Macintosh) Chrome/141',
        ipHash: await hashIp('203.0.113.7', SECRET),
        referer: 'https://mail.example.com/',
      },
      // The admin's mint went through `call`, which sends none of these.
      { event: 'mint', country: null, city: null, region: null, asOrg: null, ua: null, ipHash: null, referer: null },
    ])
  })

  it('returns a link’s trail and its activity summary', async () => {
    const cookie = await asAdmin()
    const minted = await post('/grants', { name: 'Bob', scopes: ['reports'] }, cookie)
    const id: string = minted.body.grant.id
    await post('/exchange', { token: minted.body.token })
    await handle(new Request(`https://x.test/api/auth/whoami?key=${minted.body.token}`))

    // Newest first, so the admin who minted it is the tail of the trail.
    const log = await call(`/log?grant=${id}`, {}, cookie)
    expect(log.body.events.map((e: { event: string; sessionSub: string }) => [e.event, e.sessionSub])).toEqual([
      ['redeem', `g:${id}`],
      ['mint', 'e:boss@openathena.ai'],
    ])

    // Routes don't take an injected clock (that seam is core-level), so the two
    // timestamps are wall-clock: assert they're the same recent second, then
    // compare the rest exactly.
    const activity = await call(`/grants/${id}/activity`, {}, cookie)
    const nowS = Math.floor(Date.now() / 1000)
    const { firstSeen, lastSeen, ...rest } = activity.body
    expect([firstSeen === lastSeen, nowS - firstSeen < 10]).toEqual([true, true])
    expect(rest).toEqual({
      grantId: id,
      distinctIps: 0, // no CF-Connecting-IP on these requests
      countries: [],
      views: 0,
      topPaths: [], previews: 0, previewBots: [], botRedeems: 0, staffClicks: [],
    })
  })
})

describe('editing a link\'s scopes', () => {
  const patch = (id: string, data: unknown, cookie?: string) => call(`/grants/${id}`, { method: 'PATCH', body: JSON.stringify(data) }, cookie)
  const mint = async (scopes = ['a', 'b']) => {
    const admin = await asAdmin()
    const minted = await post('/grants', { name: 'Bob', scopes }, admin)
    return { admin, id: minted.body.grant.id as string, token: minted.body.token as string }
  }
  const scopesOf = async (id: string) => (await gate.byId(id))!.scopes

  it('a session already redeemed loses a removed scope and gains an added one on its next request', async () => {
    const { admin, id, token } = await mint()
    const session = pair((await post('/exchange', { token })).setCookie!)
    expect((await call('/whoami', {}, session)).body.scopes).toEqual(['a', 'b'])

    const res = await patch(id, { scopes: ['b', 'c'] }, admin)
    expect([res.status, res.body.grant.scopes]).toEqual([200, ['b', 'c']])
    expect((await call('/whoami', {}, session)).body.scopes).toEqual(['b', 'c'])
    expect(await scopesOf(id)).toEqual(['b', 'c'])
  })

  it.each([
    ['empty', []],
    ['not a list', 'a'],
    ['null', null],
    ['not strings', ['a', 1]],
    ['blank', ['']],
    ['two names in one', ['a b']],
    ['a comma', ['a,b']],
  ])('refuses %s, and changes nothing', async (_, scopes) => {
    const { admin, id } = await mint()
    const res = await patch(id, { scopes, name: 'Changed' }, admin)
    expect([res.status, res.body]).toEqual([400, { error: 'scopes must be a non-empty list of names' }])
    const grant = (await gate.byId(id))!
    expect([grant.scopes, grant.name]).toEqual([['a', 'b'], 'Bob'])
  })

  it('collapses a repeat', async () => {
    const { admin, id } = await mint()
    expect((await patch(id, { scopes: ['c', 'c'] }, admin)).body.grant.scopes).toEqual(['c'])
  })

  it('refuses a revoked link with a 409', async () => {
    const { admin, id } = await mint()
    await post(`/grants/${id}/revoke`, {}, admin)
    expect(await patch(id, { scopes: ['c'] }, admin)).toMatchObject({ status: 409, body: { error: 'link is revoked' } })
    expect(await scopesOf(id)).toEqual(['a', 'b'])
  })

  it('needs an admin', async () => {
    const { id, token } = await mint()
    const session = pair((await post('/exchange', { token })).setCookie!)
    expect((await patch(id, { scopes: ['c'] })).status).toBe(401)
    expect((await patch(id, { scopes: ['*'] }, session)).status).toBe(403)
    expect(await scopesOf(id)).toEqual(['a', 'b'])
  })

  it("can't touch another creator's link when grants are scoped to their creator", async () => {
    const g = createGate({ store: d1GrantStore(db), secret: SECRET, policy: anyEmailPolicy(['*']) })
    const h = authRoutes(g, { creatorOf: a => (a.kind === 'sso' ? a.email : 'anon'), scopeToCreator: (a: Auth) => (a.kind === 'sso' ? a.email : undefined) })
    const cookieFor = async (email: string) => pair((await g.signIn(email, new Request('https://x.test/'), NOW))!.cookie)
    const send = (cookie: string, path: string, method: string, data: unknown) =>
      h(new Request(url(path), { method, headers: { Cookie: cookie }, body: JSON.stringify(data) }))
    const [alice, bob] = await Promise.all([cookieFor('alice@demo.test'), cookieFor('bob@demo.test')])
    const minted = (await (await send(alice, '/grants', 'POST', { scopes: ['a'] }))!.json()) as { grant: { id: string } }
    const id = minted.grant.id
    expect((await send(bob, `/grants/${id}`, 'PATCH', { scopes: ['b'] }))!.status).toBe(404)
    expect((await g.byId(id))!.scopes).toEqual(['a'])
    expect((await send(alice, `/grants/${id}`, 'PATCH', { scopes: ['b'] }))!.status).toBe(200)
    expect((await g.byId(id))!.scopes).toEqual(['b'])
  })

  it('logs both sets, and just the key when nothing changed', async () => {
    const { admin, id } = await mint()
    await patch(id, { scopes: ['b', 'c'] }, admin)
    await patch(id, { scopes: ['b', 'c'] }, admin)
    await patch(id, { scopes: ['d'], email: 'bob@demo.test' }, admin)
    const { results } = await db.prepare("SELECT reason FROM access_log WHERE event = 'update' AND grant_id = ? ORDER BY id").bind(id).all<{ reason: string }>()
    expect(results.map(r => r.reason)).toEqual(['scopes; scopes a b -> b c', 'scopes', 'email,scopes; scopes b c -> d'])
  })

  it("leaves createdBy alone, whatever's sent", async () => {
    const { admin, id } = await mint()
    await patch(id, { createdBy: 'mallory', scopes: ['c'] }, admin)
    expect((await gate.byId(id))!.createdBy).toBe('boss@openathena.ai')
  })

  it('leaves an allowlist row as it was', async () => {
    const allowlist = d1Allowlist(db)
    const h = authRoutes(gate, { audit: d1AuditQuery(db), allowlist })
    const admin = await asAdmin()
    const send = async (path: string, method: string, data: unknown) =>
      (await h(new Request(url(path), { method, headers: { Cookie: admin }, body: JSON.stringify(data) })))!.json() as Promise<{ grant: { id: string } }>
    const { grant } = await send('/grants', 'POST', { scopes: ['a'], email: 'bob@demo.test', allowlist: true })
    await send(`/grants/${grant.id}`, 'PATCH', { scopes: ['b'] })
    expect(await allowlist.lookup('bob@demo.test')).toEqual(['a'])
  })
})
