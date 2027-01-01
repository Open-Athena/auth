import { beforeEach, describe, expect, it } from 'vitest'
import { d1GrantStore } from '../src/adapters/d1.js'
import { createGate } from '../src/core/gate.js'
import type { EmailPolicy } from '../src/core/policy.js'
import { authRoutes } from '../src/core/routes.js'
import { testDb } from './d1-shim.js'

const SECRET = 'test-secret-0123456789abcdef'
const NOW = Date.parse('2026-12-31T00:00:00Z')

/** `ops@` gets the admin scope from the app's own policy, `all@` the wildcard, everyone else `read`. */
const policy: EmailPolicy = async email =>
  email === 'ops@x.test' ? ['admin', 'read'] : email === 'all@x.test' ? ['*'] : email === 'staff@x.test' ? ['owner'] : ['read']

let db: D1Database
beforeEach(async () => {
  db = await testDb()
})

/** Per address: `/whoami`'s `admin`, and the status of an admin route (`GET /grants`), side by side. */
async function seen(gateOpts: { adminScope?: string }, routeOpts: { adminScope?: string }, emails: string[]) {
  const gate = createGate({ store: d1GrantStore(db), secret: SECRET, adminEmails: ['boss@x.test'], policy, ...gateOpts })
  const routes = authRoutes(gate, routeOpts)
  const out: [string, boolean, number][] = []
  for (const email of emails) {
    const cookie = (await gate.signIn(email, new Request('https://x.test/'), NOW))!.cookie.split(';')[0]!
    const get = async (path: string) => (await routes(new Request(`https://x.test/api/auth${path}`, { headers: { cookie } })))!
    const who = (await (await get('/whoami')).json()) as { admin: boolean }
    out.push([email, who.admin, (await get('/grants')).status])
  }
  return out
}

describe('`admin` follows the admin scope', () => {
  it('is true for a listed admin and for an address the policy grants `admin` or `*`, as the admin routes agree', async () => {
    expect(await seen({}, {}, ['boss@x.test', 'ops@x.test', 'all@x.test', 'reader@x.test'])).toEqual([
      ['boss@x.test', true, 200],
      ['ops@x.test', true, 200],
      ['all@x.test', true, 200],
      ['reader@x.test', false, 403],
    ])
  })

  it('a gate `adminScope` moves both: the flag and, by default, the admin routes', async () => {
    expect(await seen({ adminScope: 'owner' }, {}, ['staff@x.test', 'ops@x.test', 'boss@x.test'])).toEqual([
      ['staff@x.test', true, 200],
      ['ops@x.test', false, 403],
      ['boss@x.test', true, 200],
    ])
  })

  it('a share link is never `admin`, even minted with the admin scope', async () => {
    const gate = createGate({ store: d1GrantStore(db), secret: SECRET, adminEmails: ['boss@x.test'] })
    const { token } = await gate.mint({ name: 'ops link', scopes: ['admin'], createdBy: 'boss@x.test' }, NOW)
    const res = await gate.redeem(token, new Request('https://x.test/'), NOW)
    expect(res.ok && [res.auth.kind, res.auth.admin, gate.whoami(res.auth).admin]).toEqual(['grant', false, false])
  })
})
