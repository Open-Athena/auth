/**
 * Passwordless email sign-in for addresses that can't (or won't) use Google.
 *
 * One pending-auth row backs two ways to prove control of an inbox, the Slack
 * pattern:
 *
 *  - a **magic link** (`verifyLink`) — the happy path, one tap. Mail gateways
 *    fetch every link in a message before the person sees it, so the link only
 *    signs in a browser that shows it: the one that asked (it holds a cookie
 *    `start` set) at once, any other from a page that signs in from script once
 *    it's visible. A known scanner never signs in (`mailScanner`);
 *  - a **6-digit code** (`verifyCode`) — typed back into the original tab, which
 *    is what rescues the cross-device case (the mail is on your phone, the tab
 *    is on your laptop).
 *
 * Both the token and the code are stored hashed (SHA-256, like a grant token),
 * the row is single-use and short-lived, and the code's guess count is capped.
 * Nothing here is persisted beyond the row — the session it ultimately mints is
 * an ordinary `gate.signIn`, so TTL and scopes are unchanged. Given the store as
 * `emailSignIns`, the gate keeps the row as the session's: revoking it
 * (`gate.revokeSignIn`) ends that session, as revoking a share link ends its.
 *
 * A sign-in can also finish something the visitor started before verifying (a staged draft, a queued download): `start`
 * takes the app's `ref`, an opaque key into its own storage, and the page the link lands on (`next`). The link lands
 * there with `?signin=<id>`, and `gate.consumeRef` hands the ref back once, to the session that sign-in minted, and only
 * in the browser that asked for it: a sign-in finished anywhere else voids its ref, so nobody can stage an action for
 * someone else's inbox to complete. The code endpoint must be under the link's directory, as the reference mount has
 * it, for a typed code to show it's that browser.
 *
 * These are mountable handlers (`({ request }) => Response`), the same shape as
 * the OIDC adapter's `oidcStart`/`oidcCallback`, so a consumer wires them as
 * Functions at whatever paths it likes.
 */
import { requestMeta } from './audit.js'
import { mailScanner } from './bots.js'
import type { Gate } from './gate.js'
import { RetainedLoginError } from './retained.js'
import type { SendEmail } from './email.js'
import { safeNext } from './next.js'
import { isSecureRequest, readCookie, sessionCookie } from './session.js'
import type { PendingAuthStore } from './store.js'
import { generateId, generateToken, hashToken } from './tokens.js'

/** A row in `pending_auth`. Times are epoch seconds. */
export interface PendingAuth {
  id: string
  email: string
  tokenHash: string
  codeHash: string
  createdAt: number
  expiresAt: number
  consumedAt: number | null
  attempts: number
  /** HMAC of the client IP the send came from, or null when no IP was present. */
  ipHash: string | null
  /** Hash of the binder cookie `start` gave the browser that asked: a link opened there signs in at once. */
  binderHash?: string | null
  /** When the sign-in was revoked (`gate.revokeSignIn`, or signing out): its session ends, and an unused link is spent. */
  revokedAt?: number | null
  /** The app's key to what it staged for this sign-in to finish (`start`'s `ref`), handed back once by `gate.consumeRef`. */
  ref?: string | null
  /** Where the link lands (`start`'s `next`), ahead of the link's own `next`. */
  next?: string | null
  /** When the ref was handed to the app, or voided because the sign-in finished in another browser. */
  refSpentAt?: number | null
}

export interface EmailCodeOptions {
  gate: Gate
  /** The pending sign-ins. Default the gate's `emailSignIns`; one of them is required. */
  store?: PendingAuthStore
  /** Delivery. Reuse an adapter (`resendEmail`) or any `SendEmail`. */
  send: SendEmail
  /** `Name <addr@domain>`; the domain must be one the provider has verified. */
  from: string
  /** Builds the magic-link URL from the raw token. The app owns its URL space. */
  linkFor: (token: string) => string
  /** Shown in the subject and body. Default `this site`. */
  appName?: string
  /** How long a link/code is valid. Default 900s (15 min). */
  ttlS?: number
  /** Wrong-code guesses allowed before the row is spent. Default 5. */
  maxAttempts?: number
  /**
   * Cap sends within `windowS`, per address and per source IP. The per-IP cap
   * (default 10) is looser than per-email (default 3) so a shared NAT doesn't
   * lock out colleagues, while still blunting one IP fanning out across many
   * allowed addresses. The client IP is read from `CF-Connecting-IP` /
   * `X-Forwarded-For`; absent it (local, tests), only the per-email cap applies.
   */
  rateLimit?: { windowS?: number; maxPerEmail?: number; maxPerIp?: number }
  /** Where a successful link lands. Only same-origin paths; default `/`. */
  defaultNext?: string
  /**
   * Networks (`cf.asOrganization`) whose requests never sign in by link. Default `MAIL_SCANNER_NETWORKS`. (User-agents
   * come from the gate's `previewBots`.)
   */
  scannerNetworks?: readonly RegExp[]
  /**
   * Where the pages `verifyLink` shows send a new-link request and a code: `start` and `code`, relative to the link
   * (their siblings, as the reference mount has them) unless given.
   */
  endpoints?: { start?: string; code?: string }
  nowMs?: () => number
}

/** The response every `start` returns, allowed address or not — no allowlist oracle. */
interface StartResult {
  status: 'sent'
  /** Names the pending flow for code entry and polling. Not a secret on its own. */
  id: string
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const enc = new TextEncoder()
/** The longest `ref` `start` takes, in UTF-8 bytes. */
export const MAX_REF_BYTES = 256
/** A binder `start` gave (`generateToken`'s shape): one the browser already holds is kept. */
const BINDER_RE = /^[\w-]{32}$/
const ORIGIN = 'https://same-origin.invalid'

/** `next` (already a safe local path) with `?signin=<id>`, for the page that finishes a staged action. */
function withSignIn(next: string, id: string): string {
  const url = new URL(next, ORIGIN)
  url.searchParams.set('signin', id)
  return url.pathname + url.search + url.hash
}

/** Where a live sign-in's link lands: its own `next` ahead of the link's, marked with its id when it carries a ref. */
const landing = (row: PendingAuth, fallback: string): string =>
  row.ref != null ? withSignIn(row.next ?? fallback, row.id) : (row.next ?? fallback)

const json = (data: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(data) + '\n', {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  })

/** A uniform 6-digit code. Rejection-sampled so `% 1e6` carries no modulo bias. */
function sixDigitCode(): string {
  const buf = new Uint32Array(1)
  let n: number
  // 4_000_000_000 is the largest multiple of 1e6 below 2^32; rejecting above it
  // leaves a range that divides evenly, so every code is equally likely.
  do {
    crypto.getRandomValues(buf)
    n = buf[0]!
  } while (n >= 4_000_000_000)
  return String(n % 1_000_000).padStart(6, '0')
}

const hashCode = (email: string, code: string): Promise<string> => hashToken(`${email}:${code}`)

/** A live row, or null: covers absent, already-consumed, and expired identically. */
function usable(row: PendingAuth | null, nowS: number): PendingAuth | null {
  if (!row || row.consumedAt !== null || (row.revokedAt ?? null) !== null || row.expiresAt <= nowS) return null
  return row
}

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const esc = (s: string): string => s.replace(/[&<>"']/g, c => ESC[c]!)

interface LinkPageConfig {
  /** Submit the sign-in form once the page is visible (not under automation). */
  auto?: boolean
  /** The pending row the code box checks against, when there is one. */
  id?: string
}

/**
 * What the link's pages run: the visible-only auto sign-in, the code box, and the new-link request. Data comes in as
 * `CFG`; the elements it looks for are optional.
 */
const LINK_PAGE_SCRIPT = `(() => {
  const $ = id => document.getElementById(id)
  const say = text => { $('msg').textContent = text }
  const post = (url, body) => fetch(url, {
    method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }).then(r => r.json().then(j => [r.ok, j], () => [false, {}]))
  if (CFG.auto && !navigator.webdriver) {
    let sent = false
    const go = () => {
      if (sent || document.visibilityState !== 'visible') return
      requestAnimationFrame(() => {
        if (sent) return
        sent = true
        $('h').textContent = 'Signing you in\u2026'
        $('f').hidden = true
        $('f').submit()
      })
    }
    document.addEventListener('visibilitychange', go)
    go()
  }
  let id = CFG.id
  const code = $('code'), resend = $('resend')
  if (code) code.addEventListener('submit', e => {
    e.preventDefault()
    say('Checking\u2026')
    post(CFG.code, { id, code: String(new FormData(code).get('code')).trim() }).then(
      ([ok, j]) => ok && j.ok ? location.assign(CFG.next) : say("That code didn't work. Check it, or ask for a new one."),
      () => say('Something went wrong. Try again.'))
  })
  if (resend) resend.addEventListener('submit', e => {
    e.preventDefault()
    say('Sending\u2026')
    post(CFG.start, { email: String(new FormData(resend).get('email')).trim() }).then(([ok, j]) => {
      if (!ok || j.status !== 'sent') return say("That address doesn't look right.")
      id = j.id
      code.hidden = false
      say('Sent. Open the new link, or enter its code here.')
    }, () => say('Something went wrong. Try again.'))
  })
})()`

const LINK_PAGE_CSS = `:root { color-scheme: light dark; font: 16px/1.5 system-ui, sans-serif }
body { box-sizing: border-box; display: grid; margin: 0; min-height: 100vh; padding: 16px; place-items: center }
main { max-width: 26rem; width: 100% }
h1 { font-size: 1.25rem; margin: 0 0 .75rem }
form { display: flex; gap: .5rem; margin: 1rem 0 }
input { flex: 1; font: inherit; min-width: 0; padding: .5rem .625rem }
button { cursor: pointer; font: inherit; padding: .5rem 1rem }
[hidden], #msg:empty { display: none }`

/** One of `verifyLink`'s pages: never cached, never framed, its own script and styles only. */
function linkPage(title: string, body: string, cfg: LinkPageConfig & { next: string; start: string; code: string }): Response {
  const nonce = generateToken()
  const data = JSON.stringify(cfg).replace(/</g, '\\u003c')
  const html = [
    '<!doctype html>',
    `<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<meta name="robots" content="noindex"><title>${esc(title)}</title><style nonce="${nonce}">${LINK_PAGE_CSS}</style></head>`,
    `<body><main>${body}</main><script nonce="${nonce}">const CFG = ${data};\n${LINK_PAGE_SCRIPT}</script></body></html>`,
    '',
  ].join('\n')
  return new Response(html, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex',
    },
  })
}

export function emailCodeAuth(opts: EmailCodeOptions) {
  const {
    gate,
    send,
    from,
    linkFor,
    appName = 'this site',
    ttlS = 900,
    maxAttempts = 5,
    defaultNext = '/',
    scannerNetworks,
    endpoints = {},
    nowMs = Date.now,
  } = opts
  const store: PendingAuthStore =
    opts.store ??
    gate.emailSignIns ??
    (() => {
      throw new TypeError('emailCodeAuth: no `store`, and the gate has no `emailSignIns`')
    })()
  const windowS = opts.rateLimit?.windowS ?? 900
  const maxPerEmail = opts.rateLimit?.maxPerEmail ?? 3
  const maxPerIp = opts.rateLimit?.maxPerIp ?? 10
  const sec = (ms: number): number => Math.floor(ms / 1000)

  /** The cookie naming the browser that asked: random, held as long as a link lives, sent only to the link's path. */
  const binderName = `${gate.cookieName}_pending`
  const binderOpts = (req: Request) => {
    // A `__Host-` name requires `Path=/`; otherwise the link's directory, so the binder goes nowhere else.
    const link = new URL(linkFor(''), req.url).pathname
    const path = binderName.startsWith('__Host-') ? '/' : link.slice(0, link.lastIndexOf('/') + 1) || '/'
    return { name: binderName, ttlS, secure: isSecureRequest(req), path }
  }

  /**
   * Begin a sign-in: mail a link + code to `email`, but only if the gate would
   * admit it. The response is identical for allowed and not-allowed addresses
   * (and for a rate-limited one) so an anonymous caller can't probe the
   * allowlist — a not-allowed address simply never receives mail, and its `id`
   * names a flow that no code will ever satisfy. The UI offers request-access
   * alongside, which is where a genuinely-not-allowed person goes.
   *
   * Pass `waitUntil` (the Pages Function context has it) so the mail send is
   * scheduled rather than awaited: otherwise the admitted path blocks on
   * delivery while the early-return paths don't, and that latency gap is itself
   * a (coarse) allowlist oracle. Without it, delivery is awaited inline.
   */
  async function start({
    request,
    waitUntil,
  }: {
    request: Request
    waitUntil?: (p: Promise<unknown>) => void
  }): Promise<Response> {
    const body = (await request.json().catch(() => ({}))) as { email?: unknown; ref?: unknown; next?: unknown }
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
    // A malformed address is a client error, not an allowlist signal, so it may
    // answer differently. So is a bad `ref`: it's the app's, not the address's.
    if (!EMAIL_RE.test(email)) return json({ status: 'invalid-email' }, 400)
    const ref = body.ref ?? null
    if (ref !== null && (typeof ref !== 'string' || !ref || enc.encode(ref).length > MAX_REF_BYTES)) {
      return json({ status: 'invalid-ref' }, 400)
    }
    if (ref !== null && !(gate.emailSignIns && store.spendRef)) {
      throw new TypeError("emailCodeAuth: a `ref` needs the gate's `emailSignIns`, and a store with `spendRef`")
    }
    const next = typeof body.next === 'string' ? safeNext(body.next, defaultNext) : null

    const nowS = sec(nowMs())
    const constant: StartResult = { status: 'sent', id: generateId() }
    const { ipHash } = await requestMeta(request, gate.secret)
    // Every answer binds this browser, admitted or not, so the cookie isn't an allowlist oracle either. A browser keeps
    // its binder across the sign-ins it asks for, so each of their links still signs in at once there.
    const held = readCookie(request, binderName)
    const binder = held !== null && BINDER_RE.test(held) ? held : generateToken()
    const sent = (): Response => json(constant, 200, { 'set-cookie': sessionCookie(binder, binderOpts(request)) })

    const recent = await store.countSince(email, nowS - windowS)
    if (recent >= maxPerEmail) return sent()
    // Per-IP cap: only meaningful once an IP is known. Rows exist only for
    // admitted addresses, so this bounds how fast one source can fan mail out
    // across the allowlist, not anonymous probing (which sends nothing).
    if (ipHash && (await store.countSinceByIp(ipHash, nowS - windowS)) >= maxPerIp) return sent()

    const scopes = await gate.admits(email)
    if (!scopes) return sent()

    const token = generateToken()
    const code = sixDigitCode()
    const row: PendingAuth = {
      id: constant.id,
      email,
      tokenHash: await hashToken(token),
      codeHash: await hashCode(email, code),
      createdAt: nowS,
      expiresAt: nowS + ttlS,
      consumedAt: null,
      attempts: 0,
      ipHash,
      binderHash: await hashToken(binder),
      ref,
      next,
    }
    await store.insert(row)

    const minutes = Math.round(ttlS / 60)
    const link = linkFor(token)
    const deliver = send({
      from,
      to: email,
      subject: `Your sign-in code for ${appName}`,
      text: [
        `Here's your sign-in for ${appName}.`,
        ``,
        `Enter this code where you started:`,
        ``,
        `    ${code}`,
        ``,
        `Or open this link on this device:`,
        ``,
        link,
        ``,
        `The code and link both expire in ${minutes} minutes and can be used once.`,
        `If you didn't ask to sign in, you can ignore this email.`,
      ].join('\n'),
    }).catch(() => {})
    // Scheduled (constant-latency) when the runtime gives us `waitUntil`, else
    // awaited so the send still happens before the worker is torn down.
    if (waitUntil) waitUntil(deliver)
    else await deliver

    return sent()
  }

  /**
   * The magic link: `GET …?token=…&next=…`, and the `POST` its page sends. Mail gateways fetch every link in a message
   * seconds after delivery, so a `GET` signs in only the browser that asked (it holds the binder cookie `start` set),
   * and redirects to `next`. Any other `GET` gets a page that signs in from script once it's actually shown (a `POST`
   * here), so a person tapping the link in another browser or a mail app still lands signed in, and a fetch-only
   * scanner spends nothing. A known scanner (`mailScanner`: a preview agent's user-agent, Internet Explorer, a
   * mail-security network) never signs in, even by `POST`; it's logged as a `preview`. A link that can't sign in
   * (spent, expired, unknown) says so, and offers a new one.
   */
  async function verifyLink({ request }: { request: Request }): Promise<Response> {
    const url = new URL(request.url)
    const token = url.searchParams.get('token') ?? ''
    const next = safeNext(url.searchParams.get('next'), defaultNext)
    const nowS = sec(nowMs())
    const tokenHash = token ? await hashToken(token) : ''
    const found = token ? await store.byTokenHash(tokenHash) : null
    const row = usable(found, nowS)
    const pages = linkPages(request, row ? landing(row, next) : next)
    if (!row) return pages.dead(found?.email ?? '')

    const scanner = mailScanner(request, { previewBots: gate.previewBots, networks: scannerNetworks })
    if (scanner !== null) {
      await gate.logPreview(request, row.email, scanner, nowMs())
      return pages.notHere(row.id)
    }
    const bound = await asked(request, row)
    if (request.method !== 'POST' && !bound) return pages.confirm()

    if (!gate.retained && !(await store.consume(row.id, sec(nowMs())))) return pages.dead(row.email)

    let signedIn: Awaited<ReturnType<Gate['signIn']>>
    try {
      signedIn = await gate.signIn(row.email, request, nowMs(), { pendingId: row.id, email: row.email, kind: 'link', hash: tokenHash })
    } catch (e) {
      // The browser holds as many logins as the gate retains: back to the app to make room.
      if (!(e instanceof RetainedLoginError)) throw e
      if (e.code === 'email-proof-invalid') return pages.dead(row.email)
      if (e.status !== 409) return json({ ok: false, error: e.code }, e.status)
      return new Response(null, { status: 302, headers: { location: `${defaultNext}?accounts=${e.code}`, 'cache-control': 'no-store' } })
    }
    if (!signedIn) {
      return new Response(null, {
        status: 302,
        headers: { location: `${defaultNext}?denied=${encodeURIComponent(row.email)}`, 'cache-control': 'no-store' },
      })
    }
    await settleRef(row, bound)
    const headers = new Headers({ location: landing(row, next), 'cache-control': 'no-store' })
    for (const c of signedIn.cookies) headers.append('set-cookie', c)
    return new Response(null, { status: 302, headers })
  }

  /** Whether `request` comes from the browser that asked for this sign-in: it holds the binder `start` gave it. */
  async function asked(request: Request, row: PendingAuth): Promise<boolean> {
    const binder = readCookie(request, binderName)
    return binder !== null && !!row.binderHash && (await hashToken(binder)) === row.binderHash
  }

  /**
   * A ref goes only to the browser that asked: a sign-in finished anywhere else spends it unclaimed, so an action staged
   * against someone else's address can't be completed by their opening the mail.
   */
  async function settleRef(row: PendingAuth, bound: boolean): Promise<void> {
    if (row.ref != null && !bound) await store.spendRef?.(row.id, sec(nowMs()))
  }

  /** The pages a link shows when it doesn't sign in at once. */
  function linkPages(request: Request, next: string) {
    // A path when it's on this origin, so the browser resolves it against the origin it sees (behind a proxy, as in
    // `wrangler dev`, `request.url`'s can differ, and the page's `connect-src 'self'` would refuse it).
    const endpoint = (path: string | undefined, sibling: string) => {
      const u = new URL(path ?? sibling, request.url)
      return u.origin === new URL(request.url).origin ? u.pathname + u.search : u.href
    }
    const render = (title: string, body: string, cfg: LinkPageConfig) =>
      linkPage(title, body, { ...cfg, next, start: endpoint(endpoints.start, 'start'), code: endpoint(endpoints.code, 'code') })
    const app = esc(appName)
    const back = `<p><a href="${esc(next)}">Back to ${app}</a></p>`
    const codeForm = (hidden: boolean) =>
      `<form id="code"${hidden ? ' hidden' : ''}><input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="6-digit code" aria-label="6-digit code" required><button>Sign in</button></form>`
    const self = new URL(request.url)
    return {
      /** Not the browser that asked: sign in from script once the page is shown, or by the button. */
      confirm: () =>
        render(`Sign in to ${appName}`, [
          `<h1 id="h">Sign in to ${app}</h1>`,
          `<form id="f" method="post" action="${esc(self.pathname + self.search)}"><button>Sign in</button></form>`,
        ].join(''), { auto: true }),
      /** A scanner (or a person on a network or browser that looks like one): only the code signs in from here. */
      notHere: (id: string) =>
        render(`Sign in to ${appName}`, [
          `<h1>This link can't sign in here</h1>`,
          `<p>Enter the 6-digit code from the same email instead.</p>`,
          codeForm(false),
          `<p id="msg" role="status"></p>`,
          back,
        ].join(''), { id }),
      /** Spent, expired or unknown: say so, and offer a new link (to the address, when the link named one). */
      dead: (email: string) =>
        render('Sign-in link expired', [
          `<h1>This sign-in link has expired or was already used</h1>`,
          `<p>Each link works once, within ${Math.round(ttlS / 60)} minutes.</p>`,
          `<form id="resend"><input type="email" name="email" value="${esc(email)}" placeholder="you@example.com" aria-label="Email" autocomplete="email" required><button>Email me a new link</button></form>`,
          codeForm(true),
          `<p id="msg" role="status"></p>`,
          back,
        ].join(''), {}),
    }
  }

  /**
   * The code path: `POST {id, code}`. Signs the session into *this* response —
   * the original tab — which is what makes it the cross-device rescue. Every
   * failure (unknown id, expired, wrong code, too many guesses) returns the same
   * `{ ok: false }`, so a caller learns only "that didn't work", never why.
   */
  async function verifyCode({ request }: { request: Request }): Promise<Response> {
    const body = (await request.json().catch(() => ({}))) as { id?: unknown; code?: unknown }
    const id = typeof body.id === 'string' ? body.id : ''
    const code = typeof body.code === 'string' ? body.code.trim() : ''
    const nowS = sec(nowMs())
    const invalid = json({ ok: false }, 400)

    const row = usable(await store.byId(id), nowS)
    if (!row || row.attempts >= maxAttempts) return invalid
    const codeHash = await hashCode(row.email, code)
    if (codeHash !== row.codeHash) {
      await store.bumpAttempts(id)
      return invalid
    }
    if (!gate.retained && !(await store.consume(id, sec(nowMs())))) return invalid

    let signedIn: Awaited<ReturnType<Gate['signIn']>>
    try {
      signedIn = await gate.signIn(row.email, request, nowMs(), { pendingId: id, email: row.email, kind: 'code', hash: codeHash, maxAttempts })
    } catch (e) {
      if (!(e instanceof RetainedLoginError)) throw e
      if (e.code === 'email-proof-invalid') return invalid
      return json({ ok: false, error: e.code }, e.status)
    }
    if (!signedIn) return json({ ok: false }, 403)
    await settleRef(row, await asked(request, row))
    const res = json({ ok: true }, 200)
    for (const c of signedIn.cookies) res.headers.append('set-cookie', c)
    return res
  }

  /**
   * `GET …?id=…` — the original tab watches for the link being clicked *in this
   * same browser* (the cookie is then already set, so the FE just re-probes
   * whoami). Returns only a coarse status; an unknown id reads as `expired`, so
   * polling can't confirm a row exists. It never mints a session: the code does
   * that in-place, and handing one out to anyone holding the (non-secret) `id`
   * would make the id a bearer credential.
   */
  async function poll({ request }: { request: Request }): Promise<Response> {
    const id = new URL(request.url).searchParams.get('id') ?? ''
    const nowS = sec(nowMs())
    const row = await store.byId(id)
    const status = !row || row.expiresAt <= nowS ? 'expired' : row.consumedAt !== null ? 'used' : 'pending'
    return json({ status })
  }

  return { start, verifyLink, verifyCode, poll }
}
