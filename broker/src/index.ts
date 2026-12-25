/**
 * login.oa.dev: OA's sign-in broker.
 *
 * An OIDC provider (`@open-athena/auth/provider`) for OA's own apps, over a
 * gate whose only way in is Google, restricted to the Workspace domain (the
 * id_token's `hd`, not just the address), or, with `WORKSPACE_DOMAIN = "*"`,
 * open to any verified Google account (`src/domains.ts`). One
 * person per browser: picking a different Google account is Google's chooser
 * (`prompt=select_account`).
 *
 *   /.well-known/openid-configuration, /oidc/*  the provider
 *   /signin?next=/oidc/authorize?…               where the provider sends someone to sign in
 *   /signin/return?next=…                        back from Google: on to `next`, or why not
 *   /auth/google/{start,callback}                the Google flow
 *   /admin                                       the apps registered here (`ADMIN_EMAILS` only)
 *   /                                            who's signed in here; sign out
 *   /dev/signin                                  local dev only (`DEV_SIGNIN=1` and a loopback host)
 */
import { createGate, safeNext } from '@open-athena/auth'
import { d1AuditSink, d1GrantStore, d1ProfileStore } from '@open-athena/auth/d1'
import { oidcCallback, oidcStart } from '@open-athena/auth/oidc'
import { clientLookup, clientManagementRoutes, githubPreviewPrs, managementTokenAuth, generateSigningKey, hashClientSecret, oidcProviderRoutes, type PreviewPrs, type SigningJwk } from '@open-athena/auth/provider'
import { d1ClientRegistry, d1ProviderStore } from '@open-athena/auth/provider/d1'
import { adminRoutes, parseAdmins } from './admin.js'
import { clients } from './clients.js'
import { brokerPolicy, googleRestriction, redirectDomainsOf, workspaceOf } from './domains.js'
import { esc, pageFor, redirect } from './page.js'

export interface Env {
  DB: D1Database
  /** Who runs this broker, as its pages name it: "<ORG_NAME> sign-in", "<ORG_NAME> apps sign you in through here". */
  ORG_NAME: string
  /** Only this Google Workspace's accounts may sign in, or `*`: any Google account with a verified email (an open broker). Required. */
  WORKSPACE_DOMAIN: string
  /** Comma-separated: who may use `/admin`. */
  ADMIN_EMAILS?: string
  /** Callbacks `/admin` accepts must be https under this (or loopback). Several: comma-separated. */
  CLIENT_REDIRECT_DOMAIN: string
  /** Comma-separated hosts a preview client's `https://*.<host>/<path>` callback may cover (e.g. `oa-gcs-usage.pages.dev`). */
  PREVIEW_HOST_SUFFIXES?: string
  /**
   * Read-only GitHub token (`pull_requests: read` on preview clients' repos), for the preview consent page's
   * PR details (`previewSource`). Optional: without it, public repos at GitHub's anonymous rate.
   */
  GITHUB_PREVIEW_TOKEN?: string
  /** JSON array of scoped, expiring management grants. Absent = API disabled. Hashes only. */
  CLIENT_MANAGEMENT_GRANTS?: string
  SESSION_SECRET?: string
  /** A private RS256 JWK (JSON). */
  OIDC_SIGNING_KEY?: string
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  /** `1` in `.dev.vars` only: a sign-in form that skips Google, on a loopback host. */
  DEV_SIGNIN?: string
}

const SCOPE = 'member'
const AUTHORIZE = '/oidc/authorize'

const isLoopback = (url: URL) => url.hostname === 'localhost' || url.hostname === '127.0.0.1'

let devKey: Promise<SigningJwk> | null = null

/** One per isolate (and token), so its 60 s cache outlives a request. */
let prs: { token: string | undefined; lookup: PreviewPrs } | null = null
function previewPrs(token: string | undefined): PreviewPrs {
  if (!prs || prs.token !== token) prs = { token, lookup: githubPreviewPrs(token ? { token } : {}) }
  return prs.lookup
}

function config(env: Env, req: Request) {
  const url = new URL(req.url)
  const local = isLoopback(url)
  const secret = env.SESSION_SECRET ?? (local ? 'dev-only-insecure-secret-do-not-ship' : null)
  if (!secret) throw new Error('SESSION_SECRET is not configured')
  const key = env.OIDC_SIGNING_KEY
    ? Promise.resolve(JSON.parse(env.OIDC_SIGNING_KEY) as SigningJwk)
    : local
      ? (devKey ??= generateSigningKey('dev'))
      : null
  if (!key) throw new Error('OIDC_SIGNING_KEY is not configured')
  const gate = createGate({
    store: d1GrantStore(env.DB),
    audit: d1AuditSink(env.DB),
    profiles: d1ProfileStore(env.DB),
    secret,
    // `__Host-` needs Secure, which a plain-http dev server can't set.
    cookieName: url.protocol === 'https:' ? '__Host-oa_login' : 'oa_login',
    policy: brokerPolicy(workspaceOf(env.WORKSPACE_DOMAIN), SCOPE),
  })
  return { url, local, secret, key, gate }
}

/** Only the provider's own authorize URL: `/signin` is not a general-purpose redirector. */
const authorizeNext = (raw: string | null): string | null => (raw?.startsWith(`${AUTHORIZE}?`) ? raw : null)

const SSO_MESSAGES: Record<string, string> = {
  access_denied: 'Google sign-in was cancelled.',
  login_required: 'Google needs you to sign in.',
  interaction_required: 'Google needs you to sign in.',
  consent_required: 'Google needs your consent.',
  account_selection_required: 'Google needs you to choose an account.',
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { url, local, secret, key, gate } = config(env, req)
    const page = pageFor(env.ORG_NAME)
    const issuer = url.origin
    const devSignin = local && env.DEV_SIGNIN === '1'
    const registry = d1ClientRegistry(env.DB)
    const admins = parseAdmins(env.ADMIN_EMAILS)
    const workspace = workspaceOf(env.WORKSPACE_DOMAIN)
    const redirectDomains = redirectDomainsOf(env.CLIENT_REDIRECT_DOMAIN)
    if (url.pathname === '/api/clients' || url.pathname.startsWith('/api/clients/')) {
      if (!env.CLIENT_MANAGEMENT_GRANTS) return Response.json({ error: 'not found' }, { status: 404, headers: { 'cache-control': 'no-store' } })
      let authorize: ReturnType<typeof managementTokenAuth>
      try { authorize = managementTokenAuth(JSON.parse(env.CLIENT_MANAGEMENT_GRANTS)) }
      catch { return Response.json({ error: 'client management unavailable' }, { status: 503, headers: { 'cache-control': 'no-store' } }) }
      return (await clientManagementRoutes({ registry, authorize, redirectDomains, reservedClientIds: clients.map(c => c.id) })(req))!
    }
    const provider = oidcProviderRoutes({
      gate,
      issuer,
      // Locally, a client to drive the flow by hand (its callback needn't exist:
      // the code is in the redirect's Location).
      clients: devSignin
        ? [...clients, { id: 'dev-rp', secretHash: await hashClientSecret('dev-rp-secret'), redirectUris: [`${issuer}/dev/callback`] }]
        : clients,
      lookupClient: clientLookup(registry),
      keys: [await key],
      store: d1ProviderStore(env.DB),
      subjectSecret: secret,
      loginUrl: '/signin',
      previewPrs: previewPrs(env.GITHUB_PREVIEW_TOKEN),
    })
    const fromProvider = await provider(req)
    if (fromProvider) return fromProvider

    const fromAdmin = await adminRoutes({
      gate,
      org: env.ORG_NAME,
      registry,
      staticClients: clients,
      admins,
      redirectDomains,
      previewSuffixes: (env.PREVIEW_HOST_SUFFIXES ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
      signInPath: devSignin ? '/dev/signin?next=/admin' : '/auth/google/start?next=/admin',
    })(req)
    if (fromAdmin) return fromAdmin

    const google = (authParams: Record<string, string> = {}) => {
      if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return null
      const restriction = googleRestriction(workspace)
      return {
        gate,
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
        redirectUri: `${issuer}/auth/google/callback`,
        hostedDomain: restriction.hostedDomain,
        authParams: { ...restriction.authParams, ...authParams },
      }
    }

    switch (url.pathname) {
      case '/signin': {
        const next = authorizeNext(url.searchParams.get('next'))
        if (!next) return page('Nothing to sign in to', '<p>This page is reached from an app\'s sign-in.</p>', 400)
        const prompts = new Set((url.searchParams.get('prompt') ?? '').split(' ').filter(Boolean))
        if (prompts.has('login')) return new Response('Verified authentication freshness is not supported.\n', { status: 400, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } })
        const back = `/signin/return?next=${encodeURIComponent(next)}`
        if (devSignin) return redirect(`/dev/signin?next=${encodeURIComponent(back)}`)
        if (!google()) return page('Sign-in is not configured', '<p class="muted">GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are not set.</p>', 503)
        const start = new URL('/auth/google/start', issuer)
        start.searchParams.set('next', back)
        const hint = url.searchParams.get('login_hint')
        if (hint) start.searchParams.set('login_hint', hint)
        if (prompts.has('select_account')) start.searchParams.set('account', 'choose')
        return redirect(`${start.pathname}${start.search}`)
      }
      case '/signin/return': {
        const next = authorizeNext(url.searchParams.get('next'))
        if (!next) return redirect('/')
        const sso = url.searchParams.get('sso')
        if (!sso) return redirect(next)
        // Back to the app with a standard error: the same request, silently,
        // which the provider answers with `login_required` and no page.
        const giveUp = new URL(next, issuer)
        giveUp.searchParams.set('prompt', 'none')
        return page(
          'Not signed in',
          `<p>${esc(SSO_MESSAGES[sso] ?? 'Google sign-in failed.')}</p>
<div class="actions"><a class="button" href="/signin?next=${esc(encodeURIComponent(next))}&amp;prompt=select_account">Try again</a><a href="${esc(`${giveUp.pathname}${giveUp.search}`)}">Back to the app</a></div>`,
        )
      }
      case '/auth/google/start':
      case '/auth/google/callback': {
        const cfg = google()
        if (!cfg) return page('Sign-in is not configured', '<p class="muted">GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are not set.</p>', 503)
        // An app's `login_hint`, passed on by `/signin`.
        const hint = url.searchParams.get('login_hint')
        const withHint = hint ? google({ login_hint: hint })! : cfg
        return url.pathname.endsWith('/start') ? oidcStart(withHint)({ request: req }) : oidcCallback(cfg)({ request: req })
      }
      case '/signout': {
        if (req.method !== 'POST') return redirect('/')
        return redirect('/', await gate.signOutCookies(req))
      }
      case '/dev/signin': {
        if (!devSignin) return new Response('not found\n', { status: 404 })
        const safe = safeNext(url.searchParams.get('next'), '/')
        if (req.method === 'POST') {
          const email = String((await req.formData()).get('email') ?? '').trim().toLowerCase()
          const r = await gate.signIn(email, req)
          if (!r) return page('Refused', `<p>${esc(email)} ${workspace ? `isn't at ${esc(workspace)}` : 'was refused'}.</p>`, 403)
          return redirect(safe, r.cookies)
        }
        return page(
          'Dev sign-in',
          `<p class="muted">Local only: stands in for Google.</p>
<form method="post"><p><input name="email" type="email" required placeholder="you@${esc(workspace ?? 'example.com')}" autofocus></p>
<div class="actions"><button>Sign in</button></div></form>`,
        )
      }
      case '/': {
        const auth = await gate.authenticate(req)
        const denied = url.searchParams.get('denied')
        const deniedNote = denied
          ? `<p>${esc(denied)} can't sign in here${workspace ? `: only ${esc(workspace)} Workspace accounts can` : ''}.</p>`
          : ''
        if (auth?.kind === 'sso') {
          return page(
            `${env.ORG_NAME} sign-in`,
            `${deniedNote}<p>Signed in as <strong>${esc(auth.email)}</strong>.</p>
<p class="muted">${esc(env.ORG_NAME)} apps sign you in through here.</p>${admins.has(auth.email.toLowerCase()) ? '\n<p><a href="/admin">Registered apps</a></p>' : ''}
<form method="post" action="/signout" class="actions"><button>Sign out</button></form>`,
          )
        }
        const start = devSignin ? '/dev/signin?next=/' : '/auth/google/start?next=/&amp;account=choose'
        return page(
          `${env.ORG_NAME} sign-in`,
          `${deniedNote}<p class="muted">Not signed in.</p>
<div class="actions"><a class="button" href="${start}">Sign in with Google</a></div>`,
        )
      }
      default:
        return new Response('not found\n', { status: 404 })
    }
  },
} satisfies ExportedHandler<Env>
