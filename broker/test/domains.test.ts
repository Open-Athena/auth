import { describe, expect, it } from 'vitest'
import { testDbRaw } from '../../test/d1-shim.js'
import { brokerPolicy, googleRestriction, redirectDomainsOf, workspaceOf } from '../src/domains.js'
import worker, { type Env } from '../src/index.js'

const UNCONFIGURED = 'WORKSPACE_DOMAIN is not configured: a Workspace domain, or "*" for an open broker'

describe('broker domains', () => {
  it('reads WORKSPACE_DOMAIN: a Workspace domain, or `*` for an open broker', () => {
    expect([workspaceOf('openathena.ai'), workspaceOf(' @HudCoStreets.org '), workspaceOf('*'), workspaceOf(' * ')])
      .toEqual(['openathena.ai', 'hudcostreets.org', undefined, undefined])
  })

  it('refuses an unset or blank WORKSPACE_DOMAIN rather than reading it as open', () => {
    for (const raw of [undefined, '', '  ', '@']) expect(() => workspaceOf(raw)).toThrow(UNCONFIGURED)
  })

  it('reads one or several callback domains, and refuses none', () => {
    expect([redirectDomainsOf('oa.dev'), redirectDomainsOf('rbw.sh, RunsAsCoded.com,')]).toEqual([['oa.dev'], ['rbw.sh', 'runsascoded.com']])
    expect(() => redirectDomainsOf(undefined)).toThrow('CLIENT_REDIRECT_DOMAIN is not configured')
    expect(() => redirectDomainsOf(' , ')).toThrow('CLIENT_REDIRECT_DOMAIN is not configured')
  })

  it("admits only the Workspace's addresses, or (open) any address", async () => {
    const workspace = brokerPolicy('openathena.ai', 'member')
    const open = brokerPolicy(undefined, 'member')
    expect([
      await workspace('a@openathena.ai'),
      await workspace('a@gmail.com'),
      await open('a@gmail.com'),
      await open('a@openathena.ai'),
    ]).toEqual([['member'], null, ['member'], ['member']])
  })

  it("restricts the Google flow to the Workspace (hd hint and id_token check), or not at all", () => {
    expect([googleRestriction('openathena.ai'), googleRestriction(undefined)]).toEqual([
      { hostedDomain: 'openathena.ai', authParams: { hd: 'openathena.ai' } },
      { authParams: {} },
    ])
  })
})

describe('the broker worker, by WORKSPACE_DOMAIN', () => {
  /** A local broker with dev sign-in, so a POST stands in for Google's verified email. */
  const env = (workspace: string | undefined): Env => ({
    DB: testDbRaw().db,
    ORG_NAME: 'Test',
    CLIENT_REDIRECT_DOMAIN: 'oa.dev',
    DEV_SIGNIN: '1',
    ...(workspace === undefined ? {} : { WORKSPACE_DOMAIN: workspace }),
  }) as Env
  const signIn = async (workspace: string | undefined, email: string) => {
    const res = await worker.fetch(new Request('http://localhost/dev/signin?next=/', { method: 'POST', body: new URLSearchParams({ email }) }), env(workspace))
    return [res.status, res.headers.get('location')]
  }

  it("signs in only the Workspace's accounts, or (`*`) anyone", async () => {
    expect([
      await signIn('openathena.ai', 'ada@openathena.ai'),
      await signIn('openathena.ai', 'ada@gmail.com'),
      await signIn('*', 'ada@gmail.com'),
    ]).toEqual([[302, '/'], [403, null], [302, '/']])
  })

  it('serves nothing, not an open broker, when WORKSPACE_DOMAIN is unset or blank', async () => {
    await expect(signIn(undefined, 'ada@gmail.com')).rejects.toThrow(UNCONFIGURED)
    await expect(signIn('', 'ada@gmail.com')).rejects.toThrow(UNCONFIGURED)
  })
})
