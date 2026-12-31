/**
 * `__Host-` cookie names over https (`specs/done/host-prefix-cookies.md`): a browser takes a `__Host-` cookie only from
 * the host itself, so a sibling subdomain can't plant a session, a nonce or a binder the app would read. Bare names on
 * plain http (local dev), where `__Host-` (which needs `Secure`) can't be set.
 */
import { describe, expect, it } from 'vitest'
import { d1GrantStore, d1PendingAuthStore } from '../src/adapters/d1.js'
import { d1RetainedStore } from '../src/adapters/d1-retained.js'
import { markedSignedOut } from '../src/adapters/oa-login.js'
import { oidcStart } from '../src/adapters/oidc.js'
import { emailCodeAuth } from '../src/core/email-codes.js'
import { createGate, type Gate } from '../src/core/gate.js'
import { anyEmailPolicy } from '../src/core/policy.js'
import type { RetainedLimits } from '../src/core/retained-store.js'
import { emailSub, signSession } from '../src/core/session.js'
import { setCookies } from './browser-jar.js'
import { testDbRaw } from './d1-shim.js'

const SECRET = 'test-secret-0123456789abcdef'
const ANN = 'ann@x.test'
const LIMITS: RetainedLimits = {
  sessions: 4, pending: 2, gateBrowserSets: 50, gatePending: 50,
  browserTtlS: 30 * 86400, pendingTtlS: 600, retryTtlS: 86400, defaultSessionTtlS: 3600,
}

/** A `Set-Cookie` with its value (if any) elided: its name and attributes, exactly. */
const shape = (c: string): string => c.replace(/^([^=]+)=[^;]+;/, '$1=…;')

function gateFor({ retained = false, cookieName }: { retained?: boolean; cookieName?: string } = {}) {
  const t = testDbRaw(retained ? ['retained-login'] : [])
  const gate = createGate({
    store: d1GrantStore(t.db),
    secret: SECRET,
    policy: anyEmailPolicy(['verified']),
    ...(cookieName ? { cookieName } : {}),
    ...(retained ? { retained: { store: d1RetainedStore(t.db, LIMITS) } } : {}),
  })
  return { gate, signIns: d1PendingAuthStore(t.db) }
}

/** Every cookie set on the way to a sign-in (the email binder, the OIDC nonce, the no-attempt mark), then its own. */
async function cookiesAt(origin: string, retained = false): Promise<string[]> {
  const { gate, signIns } = gateFor({ retained })
  const send = async () => ({ ok: true as const })
  const flow = emailCodeAuth({ gate, store: signIns, send, from: 'App <a@app.test>', linkFor: t => `${origin}/auth/email/link?token=${t}` })
  const start = await flow.start({ request: new Request(`${origin}/auth/email/start`, { method: 'POST', body: JSON.stringify({ email: ANN }) }) })
  const google = oidcStart({ gate, clientId: 'c', clientSecret: 's', redirectUri: `${origin}/auth/google/callback` })
  const nonce = await google({ request: new Request(`${origin}/auth/google`) })
  const skip = markedSignedOut(new Request(`${origin}/`), true, new Response(null))
  const signedIn = await gate.signIn(ANN, new Request(`${origin}/`))
  return [...setCookies(start), ...setCookies(nonce), ...setCookies(skip), ...signedIn!.cookies].map(shape)
}

const who = async (gate: Gate, url: string, cookie: string): Promise<string | null> => {
  const auth = await gate.authenticate(new Request(url, { headers: { cookie } }))
  return auth?.kind === 'sso' ? auth.email : null
}

describe('cookie names', () => {
  it('over https every cookie is `__Host-`, `Secure`, `Path=/`, with no `Domain`', async () => {
    expect(await cookiesAt('https://app.test')).toEqual([
      '__Host-oa_auth_pending=…; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=900',
      '__Host-oa_oidc=…; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600',
      '__Host-oa_sso_skip=…; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=34560000',
      '__Host-oa_auth=…; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000',
    ])
    expect((await cookiesAt('https://app.test', true)).at(-1)).toBe('__Host-oa_auth_rs=…; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000')
  })

  it('over plain http they keep their bare names, and the binder its link directory', async () => {
    expect(await cookiesAt('http://localhost:3456')).toEqual([
      'oa_auth_pending=…; HttpOnly; SameSite=Lax; Path=/auth/email/; Max-Age=900',
      'oa_oidc=…; HttpOnly; SameSite=Lax; Path=/; Max-Age=600',
      'oa_sso_skip=…; HttpOnly; SameSite=Lax; Path=/; Max-Age=34560000',
      'oa_auth=…; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000',
    ])
  })

  it('takes a `cookieName` already `__Host-` as is', async () => {
    const { gate } = gateFor({ cookieName: '__Host-oa_login' })
    expect(shape((await gate.signIn(ANN, new Request('https://login.test/')))!.cookie)).toBe(
      '__Host-oa_login=…; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000',
    )
  })
})

describe('a session under the bare name', () => {
  it('over https signs no one in: a sibling subdomain could have set it', async () => {
    const { gate } = gateFor()
    const session = await signSession(emailSub(ANN), SECRET, Date.now(), 3600)
    expect([
      await who(gate, 'https://app.test/', `oa_auth=${session}`),
      await who(gate, 'https://app.test/', `__Host-oa_auth=${session}`),
      await who(gate, 'http://localhost:3456/', `oa_auth=${session}`),
    ]).toEqual([null, ANN, ANN])
  })

  it('is expired, host-only, by the next sign-in or sign-out over https', async () => {
    const leftover = (url: string) => new Request(url, { headers: { cookie: 'oa_auth=old; oa_auth_rs=old; other=keep' } })
    const { gate } = gateFor()
    const { gate: kept } = gateFor({ retained: true })
    const signIn = (await gate.signIn(ANN, leftover('https://app.test/')))!.cookies.map(shape)
    const signOut = (await gate.signOutCookies(leftover('https://app.test/'))).map(shape)
    const retainedSignIn = (await kept.signIn(ANN, leftover('https://app.test/')))!.cookies.map(shape)
    const plain = (await gate.signIn(ANN, leftover('http://localhost:3456/')))!.cookies.map(shape)
    const clean = (await gate.signIn(ANN, new Request('https://app.test/')))!.cookies.map(shape)
    const cleared = (name: string) => `${name}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`
    expect({ signIn, signOut, retainedSignIn, plain, clean }).toEqual({
      signIn: ['__Host-oa_auth=…; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000', cleared('oa_auth')],
      signOut: [cleared('__Host-oa_auth'), cleared('oa_auth')],
      retainedSignIn: ['__Host-oa_auth_rs=…; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000', cleared('oa_auth'), cleared('oa_auth_rs')],
      plain: ['oa_auth=…; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000'],
      clean: ['__Host-oa_auth=…; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000'],
    })
  })
})
