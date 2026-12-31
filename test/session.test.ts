import { describe, expect, it } from 'vitest'
import { b64uDecodeString, b64uEncode } from '../src/core/base64.js'
import {
  clearCookie,
  cookieWireName,
  emailSub,
  grantSub,
  parseSub,
  readCookie,
  sessionCookie,
  signSession,
  verifySession,
  verifySessionClaims,
} from '../src/core/session.js'

const SECRET = 'test-secret-0123456789abcdef'
const NOW = Date.parse('2026-08-16T00:00:00Z')
const DAY = 24 * 3600 * 1000

describe('signSession / verifySession', () => {
  it('round-trips a subject', async () => {
    const cookie = await signSession(emailSub('a@openathena.ai'), SECRET, NOW)
    expect(await verifySession(cookie, SECRET, NOW)).toBe('e:a@openathena.ai')
  })

  it('exposes iat via verifySessionClaims, and reads a legacy cookie without iat as iat 0', async () => {
    const cookie = await signSession('g:abc', SECRET, NOW, 3600)
    expect(await verifySessionClaims(cookie, SECRET, NOW)).toEqual({ sub: 'g:abc', iat: NOW / 1000, exp: NOW / 1000 + 3600 })

    // A cookie minted before `iat` existed: hand-forge `{v,sub,exp}` under a
    // valid signature and confirm it decodes as iat 0 (the oldest reading).
    const body = b64uEncode(new TextEncoder().encode(JSON.stringify({ v: 1, sub: 'g:abc', exp: NOW / 1000 + 3600 })))
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    const sig = b64uEncode(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)))
    expect(await verifySessionClaims(`${body}.${sig}`, SECRET, NOW)).toEqual({ sub: 'g:abc', iat: 0, exp: NOW / 1000 + 3600 })
  })

  it('encodes v/sub/iat/exp claims and an HMAC, with exp = iat + ttl', async () => {
    const cookie = await signSession('g:abc', SECRET, NOW, 3600)
    const [body, sig] = cookie.split('.')
    expect(JSON.parse(b64uDecodeString(body!))).toEqual({
      v: 1,
      sub: 'g:abc',
      iat: NOW / 1000,
      exp: NOW / 1000 + 3600,
    })
    expect(sig).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('rejects a payload swapped under a valid signature', async () => {
    const cookie = await signSession(emailSub('a@openathena.ai'), SECRET, NOW)
    const sig = cookie.split('.')[1]!
    const forged = b64uEncode(new TextEncoder().encode(JSON.stringify({ v: 1, sub: 'e:evil@example.com', exp: 4102444800 })))
    expect(await verifySession(`${forged}.${sig}`, SECRET, NOW)).toBe(null)
  })

  it('rejects a mangled signature', async () => {
    const cookie = await signSession(emailSub('a@openathena.ai'), SECRET, NOW)
    const [body, sig] = cookie.split('.')
    expect(await verifySession(`${body}.AAAA${sig!.slice(4)}`, SECRET, NOW)).toBe(null)
  })

  it('rejects the wrong secret', async () => {
    const cookie = await signSession('g:7', SECRET, NOW)
    expect(await verifySession(cookie, 'other-secret-0123456789abcdef', NOW)).toBe(null)
  })

  it('accepts up to the expiry and rejects past it', async () => {
    const cookie = await signSession('g:7', SECRET, NOW, 3600)
    expect(await verifySession(cookie, SECRET, NOW + 3599_000)).toBe('g:7')
    expect(await verifySession(cookie, SECRET, NOW + 3601_000)).toBe(null)
  })

  it('honours a custom ttl', async () => {
    const cookie = await signSession('g:7', SECRET, NOW, 90 * 24 * 3600)
    expect(await verifySession(cookie, SECRET, NOW + 60 * DAY)).toBe('g:7')
  })

  it('rejects malformed values', async () => {
    const results = await Promise.all(
      ['', 'no-dot-here', '.', 'a.b', `${b64uEncode(new TextEncoder().encode('not json'))}.AAAA`].map(v =>
        verifySession(v, SECRET, NOW),
      ),
    )
    expect(results).toEqual([null, null, null, null, null])
  })
})

describe('subjects', () => {
  it('formats and parses both kinds', () => {
    expect([emailSub('a@b.com'), grantSub('xyz')]).toEqual(['e:a@b.com', 'g:xyz'])
    expect([parseSub('e:a@b.com'), parseSub('g:xyz'), parseSub('x:1'), parseSub('')]).toEqual([
      { kind: 'email', value: 'a@b.com' },
      { kind: 'grant', value: 'xyz' },
      null,
      null,
    ])
  })
})

describe('cookies', () => {
  it('sets a `__Host-` name with HttpOnly/Secure/SameSite=Lax and the session ttl', () => {
    expect(sessionCookie('VALUE', { name: 'oa_auth', ttlS: 3600 })).toBe(
      '__Host-oa_auth=VALUE; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=3600',
    )
  })

  it('keeps the bare name and drops Secure for plain-http dev origins', () => {
    expect(sessionCookie('VALUE', { name: 'oa_auth', ttlS: 3600, secure: false })).toBe(
      'oa_auth=VALUE; HttpOnly; SameSite=Lax; Path=/; Max-Age=3600',
    )
  })

  it('clears with Max-Age=0', () => {
    expect([clearCookie({ name: 'oa_auth' }), clearCookie({ name: 'oa_auth', secure: false })]).toEqual([
      '__Host-oa_auth=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0',
      'oa_auth=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0',
    ])
  })

  it('takes a `__Host-` or `__Secure-` name as is, and a bare one exactly with `hostPrefix: false`', () => {
    expect(['__Host-oa_login', '__host-x', '__Secure-y', 'oa_auth'].map(name => cookieWireName(name, true))).toEqual([
      '__Host-oa_login', '__host-x', '__Secure-y', '__Host-oa_auth',
    ])
    expect([
      sessionCookie('V', { name: '__Host-oa_login', ttlS: 60 }),
      sessionCookie('V', { name: 'oa_auth', ttlS: 60, hostPrefix: false }),
    ]).toEqual([
      '__Host-oa_login=V; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=60',
      'oa_auth=V; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=60',
    ])
  })

  it('gives a `__Host-` cookie `Path=/`, and a bare one the path asked for', () => {
    expect([
      sessionCookie('V', { name: 'b', ttlS: 60, path: '/auth/email/' }),
      sessionCookie('V', { name: 'b', ttlS: 60, path: '/auth/email/', secure: false }),
    ]).toEqual([
      '__Host-b=V; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=60',
      'b=V; HttpOnly; SameSite=Lax; Path=/auth/email/; Max-Age=60',
    ])
  })

  it('reads one cookie out of several, tolerating "=" in the value', () => {
    const req = new Request('http://x.test/', { headers: { Cookie: 'a=1; oa_auth=v1.sig==; b=2' } })
    expect([readCookie(req, 'oa_auth'), readCookie(req, 'b'), readCookie(req, 'missing')]).toEqual(['v1.sig==', '2', null])
  })

  it('over https reads only the `__Host-` name, never the bare one a sibling subdomain could set', () => {
    const both = new Request('https://x.test/', { headers: { Cookie: 'oa_auth=tossed; __Host-oa_auth=mine' } })
    const bare = new Request('https://x.test/', { headers: { Cookie: 'oa_auth=tossed' } })
    expect([
      readCookie(both, 'oa_auth'),
      readCookie(bare, 'oa_auth'),
      readCookie(bare, 'oa_auth', { hostPrefix: false }),
      readCookie(both, '__Host-oa_auth'),
    ]).toEqual(['mine', null, 'tossed', 'mine'])
  })
})
