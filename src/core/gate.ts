/**
 * The gate: sessions and grants as peers.
 *
 * An SSO sign-in and a share link both end at the same first-party session
 * cookie; the only difference is the `sub` it carries. Grant-backed sessions
 * re-join their grant row on *every* request, so revoking a link kills every
 * session it ever minted, instantly — that property is what makes the social
 * story (assume forwarding; make it visible and revocable) actually work.
 */
import { CLEAR_KEY } from './http.js'
import { type AccessEvent, type AuditSink, nullAudit, requestMeta } from './audit.js'
import { type AssetStore, assetId, assetUri } from './assets.js'
import {
  type AvatarRef,
  type AvatarRefKind,
  InvalidImageError,
  MAX_INLINE_AVATAR_BYTES,
  bytesToDataUri,
  fetchAvatar,
  isSafeAvatarUrl,
  parseAvatarRef,
} from './avatar.js'
import { looksAutomated, PREVIEW_BOTS, type PreviewBot, previewBot } from './bots.js'
import type { Whoami } from './http.js'
import type { SessionLossReason } from './denial.js'
import { AVATAR_SEED_PENDING, type Profile, cleanName, normalizeSlackEmoji } from './profile.js'
import { type EmailPolicy, adminPolicy, firstMatch } from './policy.js'
import {
  type AccessRequest,
  DEFAULT_RATE_LIMIT,
  type Notify,
  type RateLimit,
  cleanSubject,
  isEmailish,
  noopNotify,
  subjectName,
} from './requests.js'
import {
  DEFAULT_COOKIE_NAME,
  DEFAULT_SESSION_TTL_S,
  clearCookie,
  cookieWireName,
  emailSub,
  grantSub,
  isSecureRequest,
  parseSub,
  readCookie,
  sessionCookie,
  signSession,
  inspectSessionClaims,
} from './session.js'
import type { GrantListOpts, GrantStore, PendingAuthStore, ProfileStore, RequestListOpts, RequestStore } from './store.js'
import {
  DEFAULT_DECISION_TTL_S,
  DEFAULT_REVERSAL_WINDOW_S,
  type DecisionLinkOptions,
  type DecisionVerb,
  type DecisionView,
  EMAIL_LINK_ACTOR,
  mayReverse,
  mintDecisionTokens,
  readDecisionToken,
} from './decisions.js'
import { ALL_SCOPES, type Auth, formatScopes, type Grant, type GrantPatch, holderIdentity, type NewGrant, type Subject } from './types.js'
import { openToken, sealToken } from './token-vault.js'
import { generateId, generateToken, hashIp, hashToken } from './tokens.js'
import { type RetainedOptions, retainedMode } from './retained.js'
import type { EmailProof } from './retained-store.js'

export interface GateOptions {
  store: GrantStore
  /** HMAC key for session cookies and IP hashing. */
  secret: string
  /**
   * Keep each new link's key, sealed, so staff can copy it again (a mint's `keepToken` overrides). Default false: a
   * key is shown once. Kept keys are sealed under a key derived from `tokenSecret`.
   */
  keepTokens?: boolean
  /**
   * What a link-preview bot (Slack, Gmail, iMessage…; see `previewBot`) is shown for a share link, instead of
   * redeeming it: a title, description and image for its card. Null, or no hook: the site's host only, since a preview
   * can land somewhere the recipient didn't choose.
   */
  linkPreview?: (req: Request, grant: Grant) => LinkPreview | null | Promise<LinkPreview | null>
  /** Which user-agents are preview bots. Default `PREVIEW_BOTS`; spread it to add your own. */
  previewBots?: readonly PreviewBot[]
  /**
   * A browser already signed in by email (staff, say, clicking a link drafted for someone else) keeps that session
   * when it opens a share link: nothing is redeemed, and a `staff-click` row is logged. Default true. False, or
   * `?as=recipient` on the link, redeems as before (for staff testing links as their recipients). With `retained`,
   * the link is held as an account to switch to instead (see `RetainedOptions`).
   */
  staffKeepSession?: boolean
  /**
   * The share-link query parameter. Default `key`. A list accepts each (the first present wins) and names the first
   * as the one new links use, so an app can shorten its links (`['k', 'key']`) without breaking ones already sent.
   * All of them are stripped from the URL `handleKeyParam` redirects to.
   */
  keyParam?: string | readonly string[]
  /**
   * Seals kept link keys. Default `secret`: whoever holds that can already sign a session for any link, so a
   * separate secret adds little; pass one to rotate them apart. Changing it makes kept keys unreadable (they read as
   * not kept until kept again or rotated).
   */
  tokenSecret?: string
  /** Which SSO identities are allowed, and what scopes they get. Default: admins only. */
  policy?: EmailPolicy
  /** Always allowed, always `*`. Checked ahead of `policy`. */
  adminEmails?: readonly string[]
  /**
   * The scope that makes a signed-in address an admin: `Auth.admin`, and `admin` in `/whoami`. Default `admin`;
   * `adminEmails` hold `*`, which satisfies it. `authRoutes` requires the same scope for its admin routes unless
   * given its own. A share link's `admin` is always false, even for a link minted with this scope (which those
   * routes do accept).
   */
  adminScope?: string
  cookieName?: string
  sessionTtlS?: number
  audit?: AuditSink
  /** Skip redundant `last_used_at` writes within this window. Default 60s. */
  touchIntervalS?: number
  /**
   * Log a `view` event per authenticated request (deduped per session/path/hour).
   * Off by default: the privacy-forward default, to be turned on alongside the
   * "access is logged" disclosure copy rather than silently.
   */
  logViews?: boolean
  /**
   * Drop `view` rows from self-identified automation. Default true. Only views
   * are filtered — an auth-lifecycle event from a bot is exactly the thing you
   * want to see in the log.
   */
  filterBots?: boolean
  /** Enables the request-access flow. Without it, `requestAccess` throws. */
  requests?: RequestStore
  /** Where approvals and notifications go. Default: nowhere. */
  notify?: Notify
  rateLimit?: RateLimit
  /**
   * Enables approve/deny links in the `access-requested` notification, so an
   * admin can decide from their mail client. Absent = feature off.
   */
  decisionLinks?: DecisionLinkOptions
  /** Shape of the grant minted when a request is approved. */
  approvalGrant?: {
    scopes?: string[]
    expiresInS?: number | null
    maxRedeems?: number | null
    sessionTtlS?: number | null
  }
  /**
   * Self-set profiles (name + avatar). Without it, `getProfile`/`putProfile`
   * report unconfigured and every SSO `subject` is null (initials, as today).
   */
  profiles?: ProfileStore
  /**
   * Where copied avatar bytes live, out of the row. Without it, avatars inline
   * as `data:` URIs capped at `MAX_INLINE_AVATAR_BYTES`. Either way the bytes
   * are a copy: `authRoutes` serves an `asset://` avatar from its own origin
   * (`GET <basePath>/avatar/:id`).
   */
  assets?: AssetStore
  /**
   * Let a share-link (grant) session edit its own profile. Default false: a
   * link's face is the admin's anti-forwarding signal, and a *forwarded* link
   * rewriting whose identity it shows is exactly the hazard to avoid. Even when
   * true, only an email-bound grant qualifies — an anonymous link has no
   * principal to key a profile by.
   */
  allowGrantSelfEdit?: boolean
  /**
   * Reject a profile edit within this many seconds of the last one — a durable,
   * per-principal throttle (the row's `updatedAt`), no counter store needed.
   * Default 0 (off).
   */
  profileMinEditIntervalS?: number
  /**
   * Byte cap for a copied avatar when an `AssetStore` is bound (larger faces
   * live out of the row). Default 256 KB. Without an asset store every avatar
   * is inlined, capped at `MAX_INLINE_AVATAR_BYTES`.
   */
  avatarMaxBytes?: number
  /**
   * Abort an avatar fetch after this many ms, so a slow third-party host can't
   * stall sign-in (the Google `picture` seed degrades to name-only) or a mint.
   * Default 5000; 0 disables.
   */
  avatarFetchTimeoutMs?: number
  /** Injectable fetch for server-side avatar copying. Default global. */
  fetch?: typeof globalThis.fetch
  /**
   * Opt in to retained logins: a browser keeps several logins (email sign-ins
   * and share links) and switches between them; requests act as the active
   * one. Off by default: without it nothing here reads or writes the
   * `retained_*` tables (migrations 0003 and 0004). See `RetainedOptions`.
   */
  retained?: RetainedOptions
  /**
   * The email sign-ins (`d1PendingAuthStore`, the store `emailCodeAuth` uses, which then needn't be given it again). With
   * it, an email sign-in works like a share link: the session its link or code mints names its row (`src`), and is
   * re-joined to it on every request, so `revokeSignIn` (or the person signing out) ends that session, and only that
   * one. A session naming a row is refused by a gate without this, or once the row is gone: keep rows at least as long
   * as sessions last. Needs `migrations/0010_pending_auth_revoked.sql`. In retained mode a login names its sign-in
   * the same way (`retained_sessions.src`, `migrations/0011_retained_sessions_src.sql`), and signing out of it, or
   * removing it from the browser, revokes the sign-in.
   */
  emailSignIns?: PendingAuthStore
}

export type RedeemFailure = 'bad-token' | 'revoked' | 'disabled' | 'expired' | 'exhausted'

export interface AuthenticationResult {
  auth: Auth | null
  reason: SessionLossReason | null
  credential: 'cookie' | 'token' | 'none'
  /**
   * When the session behind `auth` was minted (epoch s): its sign-in time, for
   * an identity provider's `auth_time`. Null for a token (no session) or a
   * failure; 0 for a cookie minted before sessions carried `iat`.
   */
  issuedAt: number | null
  /** The email sign-in the session came from (its `src`), when the gate keeps them (`emailSignIns`); else null. */
  signInId: string | null
}

/** Why a grant was refused — checked in the order an admin would explain it. */
const denyReason = (grant: Grant): RedeemFailure =>
  grant.revokedAt !== null ? 'revoked' : grant.disabledAt !== null ? 'disabled' : 'expired'

export type RequestAccessResult =
  /** Policy matched: a grant was minted and handed to `notify` immediately. */
  | { status: 'auto'; request: AccessRequest; grant: Grant; token: string }
  /** Waiting on an admin. Also returned for a re-submit, with the original row. */
  | { status: 'pending'; request: AccessRequest }
  | { status: 'invalid' }
  | { status: 'rate-limited' }

export type RedeemResult =
  | {
      ok: true
      grant: Grant
      /** Who the browser is now: the link's holder, or (retained mode, link held for later) the login that stayed active. */
      auth: Auth
      cookie: string
      /** Every `Set-Cookie` to send (retained mode may also clear a single-session cookie). */
      cookies: string[]
      /** Retained mode: the link was held as an account to switch to (`AccountsResponse.incoming`), not signed into. */
      incoming?: string
      /** Retained mode: the browser's selection context after this exchange. */
      selection?: string
    }
  | { ok: false; reason: RedeemFailure }
  /**
   * A link-preview bot, not a person: nothing was redeemed (no session, no count, the key still works for the
   * human's click), and a `preview` row was logged. Send `response`: a small page with the link's card.
   */
  | { ok: false; reason: 'preview'; bot: string; response: Response }
  /** A browser signed in by email opened the link (`staffKeepSession`): it stays who it was. `response` drops the key. */
  | { ok: false; reason: 'staff'; email: string; response: Response }
  /** `?key=-` (`CLEAR_KEY`): the browser's link session ended (an email sign-in stays). `response` drops the key. */
  | { ok: false; reason: 'cleared'; response: Response; cookies: string[] }

export { CLEAR_KEY } from './http.js'

/** A share link's card for link-preview bots (`GateOptions.linkPreview`). */
export interface LinkPreview {
  title: string
  description?: string
  /** An absolute https image URL. */
  image?: string
}

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** A minimal page carrying a link's Open Graph / Twitter card, marked `noindex`. */
export function linkPreviewPage(preview: LinkPreview): Response {
  const meta = (attr: string, key: string, value: string | undefined) =>
    value === undefined ? '' : `<meta ${attr}="${key}" content="${escapeHtml(value)}">\n`
  const html = '<!doctype html>\n<html><head><meta charset="utf-8">\n<meta name="robots" content="noindex, nofollow">\n'
    + `<title>${escapeHtml(preview.title)}</title>\n`
    + meta('property', 'og:title', preview.title)
    + meta('property', 'og:description', preview.description)
    + meta('name', 'description', preview.description)
    + meta('property', 'og:image', preview.image)
    + meta('name', 'twitter:card', preview.image ? 'summary_large_image' : 'summary')
    + '</head><body></body></html>\n'
  return new Response(html, {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex, nofollow' },
  })
}

export interface MintResult {
  grant: Grant
  /** The raw token. Returned exactly once — only its hash is stored. */
  token: string
}

/**
 * How a caller supplies an avatar to `putProfile`. Every source is copied
 * server-side (`copyAvatar`) — a live remote URL is never persisted. `null` clears the avatar; `undefined` leaves it unchanged.
 */
/**
 * What an admin may change on a minted link: `GrantPatch`'s terms, plus the
 * holder's name and face. The holder's `subject` is never taken as given, so
 * an avatar can't skip the copy.
 */
export interface GrantEdit extends Omit<GrantPatch, 'subject'> {
  /** The holder's display name (`subject.name`); null or blank clears it. */
  subjectName?: string | null
  /** The holder's face: anything `copyAvatar` takes, copied before it's stored; null clears it. */
  avatar?: string | null
}

/** A service link is a job's, never a person's, so it can't also be bound to an email. */
export class ServiceGrantEmailError extends Error {
  constructor() {
    super('a service link cannot be bound to an email')
    this.name = 'ServiceGrantEmailError'
  }
}

export type AvatarInput =
  | { upload: Uint8Array }
  /** Anything `parseAvatarRef` takes: a profile URL, handle, image URL, or `data:` URI. */
  | { ref: string }
  | { gravatar: true }
  | null
  | undefined

export interface ProfileInput {
  name?: string | null
  avatar?: AvatarInput
}

export type PutProfileResult =
  | { ok: true; profile: Profile }
  /** No profile store bound. */
  | { ok: false; reason: 'unconfigured' }
  /** A bare/grant session that may not self-edit. */
  | { ok: false; reason: 'forbidden' }
  /** Edited again within `profileMinEditIntervalS`. */
  | { ok: false; reason: 'rate-limited' }
  /** The supplied avatar bytes/url/handle were not an acceptable image. */
  | { ok: false; reason: 'invalid-avatar'; detail: string }

const sec = (nowMs: number): number => Math.floor(nowMs / 1000)

/**
 * Wrap a fetch so each call aborts after `ms`. Used only on the profile-seed
 * avatar fetch, which sits on the sign-in latency path against a third-party
 * host; `ms <= 0` disables it. Timing out surfaces as a rejection the seed
 * swallows into name-only, exactly the intended degradation.
 */
const withTimeout = (f: typeof globalThis.fetch, ms: number): typeof globalThis.fetch =>
  ms > 0 ? ((input, init) => f(input, { ...init, signal: AbortSignal.timeout(ms) })) as typeof globalThis.fetch : f

/**
 * Two different questions, deliberately separated.
 *
 * `canRedeem` — may this link mint a *new* session? Blocked by revoke, by
 * disable, and by expiry. (Redemption caps are checked in SQL, at redeem time,
 * so two concurrent opens can't both pass a `maxRedeems: 1` check.)
 *
 * `sessionValid` — may a session already minted from this link keep working?
 * Blocked by revoke always, and by expiry only when the link says so. Disabling
 * never touches it: "stop handing this out" is not "throw everyone out".
 */
export function canRedeem(grant: Grant, nowS: number): boolean {
  return grant.revokedAt === null && grant.disabledAt === null && !isExpired(grant, nowS)
}

export function sessionValid(grant: Grant, nowS: number): boolean {
  if (grant.revokedAt !== null) return false
  return !(grant.expiryEndsSessions && isExpired(grant, nowS))
}

const isExpired = (grant: Grant, nowS: number): boolean => grant.expiresAt !== null && grant.expiresAt <= nowS

/**
 * @deprecated Ambiguous now that redemption and session validity can differ —
 * it answers the `canRedeem` question. Kept so an adopter's import doesn't
 * break mid-upgrade.
 */
export const isActive = canRedeem

function grantAuth(grant: Grant): Auth {
  return { kind: 'grant', grant, admin: false, scopes: grant.scopes }
}

export function createGate(opts: GateOptions) {
  const {
    store,
    secret,
    keepTokens = false,
    linkPreview,
    previewBots = PREVIEW_BOTS,
    staffKeepSession = true,
    keyParam = 'key',
    adminEmails = [],
    adminScope = 'admin',
    cookieName = DEFAULT_COOKIE_NAME,
    sessionTtlS = DEFAULT_SESSION_TTL_S,
    audit = nullAudit,
    touchIntervalS = 60,
    logViews = false,
    filterBots = true,
    profiles,
    assets,
    allowGrantSelfEdit = false,
    profileMinEditIntervalS = 0,
    avatarMaxBytes = 256 * 1024,
    avatarFetchTimeoutMs = 5000,
    fetch: fetchImpl = globalThis.fetch,
    emailSignIns,
  } = opts
  const tokenSecret = opts.tokenSecret ?? secret
  const keyParams: readonly string[] = typeof keyParam === 'string' ? [keyParam] : keyParam
  if (!keyParams.length || keyParams.some(p => !p)) throw new TypeError('keyParam: expected nonempty parameter names')
  /** The share-link key this URL presents, under any accepted name (the first present), or null. */
  const presentedKey = (url: URL): string | null => {
    for (const p of keyParams) {
      const v = url.searchParams.get(p)
      if (v !== null) return v
    }
    return null
  }
  const policy: EmailPolicy = opts.policy
    ? firstMatch(adminPolicy(adminEmails), opts.policy)
    : adminPolicy(adminEmails)
  /** Listed in `adminEmails`. */
  const isAdmin = (email: string): boolean => adminEmails.some(a => a.toLowerCase() === email.toLowerCase())
  /** `Auth.admin` for a signed-in address: listed, or granted `adminScope` (or `*`) by `policy`. */
  const ssoAdmin = (email: string, scopes: readonly string[]): boolean =>
    isAdmin(email) || scopes.includes(ALL_SCOPES) || scopes.includes(adminScope)

  /**
   * The self-set identity to attach to an SSO principal, or null. Read on every
   * authenticate, same cadence as the grant re-join, so a name/face change is
   * live on the next request. Null when there's no profile store or no row —
   * `<Avatar>`/`displayName` fall back to initials exactly as before.
   */
  async function subjectFor(email: string): Promise<Subject | null> {
    if (!profiles) return null
    const p = await profiles.get(email)
    if (!p) return null
    const subject: Subject = {}
    if (p.name) subject.name = p.name
    if (p.avatar) subject.avatar = p.avatar
    if (p.slackEmoji) subject.slackEmoji = p.slackEmoji
    return Object.keys(subject).length ? subject : null
  }

  /**
   * Set or clear a person's Slack emoji (`name` or `:name:`; null clears). For broker admins and the backfill, never
   * the person: `putProfile` has no way to write it. Throws on a value that isn't an emoji name, or without a store
   * that keeps one.
   */
  async function setSlackEmoji(email: string, emoji: string | null): Promise<void> {
    if (!profiles?.setSlackEmoji) throw new Error('setSlackEmoji: the profile store keeps no Slack emoji')
    const value = emoji === null ? null : normalizeSlackEmoji(emoji)
    if (emoji !== null && value === null) throw new TypeError(`not a Slack emoji name: ${JSON.stringify(emoji)}`)
    await profiles.setSlackEmoji(email.trim().toLowerCase(), value)
  }

  const notify: Notify = opts.notify ?? noopNotify
  const retained = opts.retained
    ? retainedMode(opts.retained, {
        secret,
        gateCookie: cookieName,
        sessionTtlS,
        resolve: (req, claims, nowS, o) => resolveClaims(req, claims, nowS, o),
        grantById: id => store.byId(id),
        emailSignIns,
      })
    : null
  const log = (event: AccessEvent): Promise<void> => audit.log(event)

  async function logWithRequest(req: Request, event: Omit<AccessEvent, 'ts' | 'path'>, nowS: number, minted?: string[]): Promise<void> {
    const meta = await requestMeta(req, secret)
    await log({ ts: nowS, ...meta, sid: await browserSid(req, minted), ...event })
  }

  /**
   * Which browser a request comes from, for the access log's per-browser dedupe: a keyed hash of the cookie that names
   * its session (a retained login's handle, else the session cookie). `minted` (this response's `Set-Cookie`s) wins
   * over the request's, so a redemption shares the id of the views after it. A request with neither (a presented key)
   * is told apart by its network and user agent.
   */
  async function browserSid(req: Request, minted: string[] = []): Promise<string> {
    const set = (name: string) => {
      const wire = cookieWireName(name, isSecureRequest(req))
      return minted.map(c => c.split(';')[0]!).find(c => c.startsWith(`${wire}=`))?.slice(wire.length + 1)
    }
    for (const name of [...(retained ? [retained.handleCookie] : []), cookieName]) {
      const value = set(name) || readCookie(req, name)
      if (value) return `c:${(await hashIp(`sid:${value}`, secret)).slice(0, 16)}`
    }
    const h = req.headers
    const ip = h.get('CF-Connecting-IP') ?? h.get('X-Forwarded-For')?.split(',')[0]?.trim() ?? ''
    const ua = h.get('User-Agent') ?? ''
    return ip || ua ? `n:${(await hashIp(`sid:${ip}|${ua}`, secret)).slice(0, 16)}` : ''
  }

  function cookieFor(req: Request, value: string, ttlS: number): string {
    return sessionCookie(value, { name: cookieName, ttlS, secure: isSecureRequest(req) })
  }

  /**
   * Resolve the request's identity from (in order) a `?key=`/`Bearer` token or
   * the session cookie. The token forms let curl and scripts skip the cookie
   * exchange; they are request-scoped and never count as a redemption, since a
   * redemption means "a browser session was minted".
   */
  async function authenticateResult(
    req: Request,
    nowMs = Date.now(),
    /**
     * `logView: false` suppresses the automatic view row for this call. The
     * auth endpoints themselves use it: `/whoami` and `/track` are plumbing,
     * not pages, and logging them would bury the routes a visitor actually read
     * under one row per API call.
     */
    { logView: shouldLogView = true }: { logView?: boolean } = {},
  ): Promise<AuthenticationResult> {
    const nowS = sec(nowMs)
    let credential: AuthenticationResult['credential'] = 'none'
    const failed = (reason: SessionLossReason | null): AuthenticationResult => ({ auth: null, reason, credential, issuedAt: null, signInId: null })
    const afterAuth = async (auth: Auth, issuedAt: number | null, signInId: string | null = null): Promise<AuthenticationResult> => {
      if (logViews && shouldLogView) await logView(req, auth, nowS)
      return { auth, reason: null, credential, issuedAt, signInId }
    }
    const url = new URL(req.url)
    const bearer = req.headers.get('Authorization')?.match(/^Bearer(?:\s+(.*))?$/i)
    // `?key=-` (`CLEAR_KEY`) is an instruction to `redeem`, not a credential: no token, no deny row.
    const keyed = presentedKey(url)
    const tokenPresented = !!bearer || (keyed !== null && keyed !== CLEAR_KEY)
    const presented = bearer ? (bearer[1] ?? '') : (keyed ?? '')

    if (tokenPresented) {
      credential = 'token'
      const grant = await store.byTokenHash(await hashToken(presented))
      if (!grant) {
        await logWithRequest(req, { event: 'deny', reason: 'bad-token' }, nowS)
        return failed('invalid')
      }
      // A preview bot given `?key=` gets nothing the key opens (`redeem` shows it the link's card instead).
      const bot = bearer ? null : previewBot(req.headers.get('User-Agent'), previewBots)
      if (bot !== null) {
        await logWithRequest(req, { event: 'preview', grantId: grant.id, reason: bot }, nowS)
        return failed(null)
      }
      // A presented token is the *link* being used, not a session being
      // resumed, so disabling blocks it: "stop letting new people in" has to
      // include the person still pasting the raw link into curl.
      if (!canRedeem(grant, nowS)) {
        await logWithRequest(req, { event: 'deny', grantId: grant.id, reason: denyReason(grant) }, nowS)
        return failed(grant.revokedAt !== null ? 'revoked' : isExpired(grant, nowS) ? 'expired' : 'invalid')
      }
      await store.touch(grant.id, nowS, touchIntervalS)
      return await afterAuth(grantAuth(grant), null)
    }

    if (retained) {
      const r = await retained.authenticate(req, nowMs, shouldLogView)
      if (r !== 'absent') {
        credential = 'cookie'
        return r.auth ? await afterAuth(r.auth, r.issuedAt, r.signInId) : failed(r.reason)
      }
    }

    const cookie = readCookie(req, cookieName)
    if (cookie === null) return failed(null)
    credential = 'cookie'
    const inspected = await inspectSessionClaims(cookie, secret, nowMs)
    if (!inspected.ok) return failed(inspected.reason)
    const r = await resolveClaims(req, inspected.claims, nowS, { quiet: false })
    return r.auth ? await afterAuth(r.auth, inspected.claims.iat, inspected.claims.src ?? null) : failed(r.reason)
  }

  /**
   * A session's principal → its live identity, or why it has none. Shared by
   * the single-session cookie and a retained login: an email re-derives its
   * scopes from the policy, and a grant is re-joined every time, which is what
   * makes revocation instant. `quiet` (listing a browser's logins) neither logs
   * a deny nor touches the grant.
   */
  async function resolveClaims(
    req: Request,
    claims: { sub: string; iat: number; src?: string },
    nowS: number,
    { quiet }: { quiet: boolean },
  ): Promise<{ auth: Auth | null; reason: SessionLossReason | null }> {
    const sub = claims.sub
    const parsed = parseSub(sub)
    if (!parsed || !parsed.value) return { auth: null, reason: 'invalid' }

    if (parsed.kind === 'email') {
      // An email sign-in's session names its row, re-joined like a grant's: revoked (by an admin, or by signing out),
      // gone, or another address's, and the session is over. A gate that can't look (no `emailSignIns`) refuses it,
      // rather than honor a session that may have been revoked. The person is told only to sign in again.
      if (claims.src !== undefined) {
        const row = emailSignIns ? await emailSignIns.byId(claims.src) : null
        const revoked = (row?.revokedAt ?? null) !== null
        if (!row || row.email !== parsed.value || revoked) {
          if (!quiet) await logWithRequest(req, { event: 'deny', sessionSub: sub, reason: revoked ? 'revoked' : 'invalid' }, nowS)
          return { auth: null, reason: 'invalid' }
        }
      }
      const scopes = await policy(parsed.value)
      if (!scopes) {
        if (!quiet) await logWithRequest(req, { event: 'deny', sessionSub: sub, reason: 'not-allowed' }, nowS)
        return { auth: null, reason: 'delisted' }
      }
      return {
        auth: { kind: 'sso', email: parsed.value, admin: ssoAdmin(parsed.value, scopes), scopes, subject: await subjectFor(parsed.value) },
        reason: null,
      }
    }

    // `sessionValid`, not `canRedeem` — a disabled link keeps its existing
    // sessions alive, and an expired one only ends them if it was minted to.
    const grant = await store.byId(parsed.value)
    // A rotation with `endSessions` stamps `sessionsInvalidBefore`; a session
    // whose `iat` predates it was minted from the old link and is booted — the
    // same "re-join every request" hook that makes revoke instant.
    const rotatedOut =
      grant !== null && grant.sessionsInvalidBefore !== null && claims.iat < grant.sessionsInvalidBefore
    if (!grant || !sessionValid(grant, nowS) || rotatedOut) {
      const reason: SessionLossReason = !grant ? 'invalid' : grant.revokedAt !== null ? 'revoked' : rotatedOut ? 'rotated' : 'expired'
      if (!quiet) await logWithRequest(req, { event: 'deny', grantId: parsed.value, sessionSub: sub, reason }, nowS)
      return { auth: null, reason }
    }
    if (!quiet) await store.touch(grant.id, nowS, touchIntervalS)
    return { auth: grantAuth(grant), reason: null }
  }

  /** Existing callers keep their `Auth | null` contract. */
  async function authenticate(req: Request, nowMs = Date.now(), options: { logView?: boolean } = {}): Promise<Auth | null> {
    return (await authenticateResult(req, nowMs, options)).auth
  }

  /** Shared 401 for gated data routes as well as `/whoami`. */
  async function unauthenticated(req: Request, result?: AuthenticationResult): Promise<Response> {
    const failure = result ?? await authenticateResult(req, Date.now(), { logView: false })
    const headers = new Headers({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    const explicit = /^Bearer(?:\s|$)/i.test(req.headers.get('Authorization') ?? '') || presentedKey(new URL(req.url)) !== null
    if (!failure.auth && failure.credential === 'cookie' && !explicit) {
      if (readCookie(req, cookieName) !== null) {
        headers.append('set-cookie', expireCookie(req))
        headers.set('clear-site-data', '"cache"')
      }
      // Retained mode: the active login failed. The private cache goes, as
      // above; the browser's handle goes only if no other login is left to
      // switch to. A browser signed out on purpose (reason null) keeps both.
      if (retained && failure.reason !== null && readCookie(req, retained.handleCookie) !== null) {
        headers.set('clear-site-data', '"cache"')
        if (!(await retained.accounts(req, Date.now()))?.accounts.length) headers.append('set-cookie', retained.clearHandle(req))
      }
    }
    return new Response(JSON.stringify({ error: 'unauthenticated', reason: failure.auth ? null : failure.reason }) + '\n', { status: 401, headers })
  }


  async function logView(req: Request, auth: Auth, nowS = sec(Date.now()), path?: string): Promise<void> {
    if (filterBots && looksAutomated(req)) return
    const meta = await requestMeta(req, secret)
    await log({
      ...meta,
      sid: await browserSid(req),
      // A beacon reports the SPA route the visitor actually saw; without it the
      // log would only ever show `/api/track`, which answers nothing.
      ...(path ? { path } : {}),
      ts: nowS,
      ...(auth.kind === 'grant'
        ? { event: 'view' as const, grantId: auth.grant.id, sessionSub: grantSub(auth.grant.id) }
        : { event: 'view' as const, sessionSub: emailSub(auth.email) }),
    })
  }

  /** A link-preview bot's page for this link: the app's card, or the host alone. */
  async function previewResponse(req: Request, grant: Grant): Promise<Response> {
    const preview = (await linkPreview?.(req, grant)) ?? { title: new URL(req.url).host }
    return linkPreviewPage(preview)
  }

  /** The request's URL without the key (or `as`), as a same-origin redirect target. */
  function withoutKey(req: Request): URL {
    const url = new URL(req.url)
    for (const p of keyParams) url.searchParams.delete(p)
    url.searchParams.delete('as')
    return url
  }

  /**
   * A redirect to this URL without its key, setting `cookies`. Leading slashes collapse to one: a request for
   * `//evil.example/x` (or `/\evil.example/x`, which parses the same) must not redirect to the protocol-relative
   * `//evil.example/x`.
   */
  function dropKey(req: Request, cookies: readonly string[] = []): Response {
    const url = withoutKey(req)
    const path = url.pathname.replace(/^[/\\]+/, '/')
    const headers = new Headers({ location: `${path}${url.search}${url.hash}`, 'cache-control': 'private, no-store' })
    for (const c of cookies) headers.append('set-cookie', c)
    return new Response(null, { status: 302, headers })
  }

  /** `?key=-`: end a share-link session here, leaving an email sign-in alone. */
  async function clearLinkSession(req: Request, nowMs: number): Promise<RedeemResult> {
    const nowS = sec(nowMs)
    const bare = new Request(withoutKey(req), { headers: req.headers })
    let cookies: string[] = []
    let subs: string[] = []
    if (retained) {
      subs = await retained.clearLinks(bare, nowMs)
    } else {
      const { auth } = await authenticateResult(bare, nowMs, { logView: false })
      if (auth?.kind === 'grant') {
        cookies = [clearCookie({ name: cookieName, secure: isSecureRequest(req) })]
        subs = [grantSub(auth.grant.id)]
      }
    }
    for (const sub of subs) await logWithRequest(req, { event: 'signout', sessionSub: sub, reason: 'clear-key' }, nowS)
    return { ok: false, reason: 'cleared', response: dropKey(req, cookies), cookies }
  }

  /** `?key=<token>` -> session cookie. This is the one path that spends a redemption. */
  async function redeem(token: string, req: Request, nowMs = Date.now()): Promise<RedeemResult> {
    const nowS = sec(nowMs)
    if (token === CLEAR_KEY) return clearLinkSession(req, nowMs)
    const tokenHash = await hashToken(token)
    const existing = await store.byTokenHash(tokenHash)
    if (!existing) {
      await logWithRequest(req, { event: 'deny', reason: 'bad-token' }, nowS)
      return { ok: false, reason: 'bad-token' }
    }
    // An unfurler or mail scanner fetching the link isn't the recipient opening it: no session, no redemption (so a
    // `maxRedeems` link isn't used up by previews), and the key stays good for the human's click.
    const bot = previewBot(req.headers.get('User-Agent'), previewBots)
    if (bot !== null && canRedeem(existing, nowS)) {
      await logWithRequest(req, { event: 'preview', grantId: existing.id, reason: bot }, nowS)
      return { ok: false, reason: 'preview', bot, response: await previewResponse(req, existing) }
    }
    // Staff opening a link drafted for someone else stay themselves, rather than becoming that someone.
    // (Retained mode has its own answer: the link is held as an account to switch to, and spends nothing.)
    if (staffKeepSession && !retained && new URL(req.url).searchParams.get('as') !== 'recipient') {
      const { auth } = await authenticateResult(new Request(withoutKey(req), { headers: req.headers }), nowMs, { logView: false })
      if (auth?.kind === 'sso') {
        await logWithRequest(req, { event: 'staff-click', grantId: existing.id, sessionSub: emailSub(auth.email) }, nowS)
        return { ok: false, reason: 'staff', email: auth.email, response: dropKey(req) }
      }
    }
    if (retained) {
      // A link this browser can't redeem leaves its logins as they are: a bad
      // link never signs a member out.
      if (!canRedeem(existing, nowS)) {
        const reason = denyReason(existing)
        await logWithRequest(req, { event: 'deny', grantId: existing.id, reason }, nowS)
        return { ok: false, reason }
      }
      const r = await retained.incoming(req, existing, tokenHash, nowMs)
      if (!r.ok) {
        const now = await store.byId(existing.id)
        const reason: RedeemFailure = now && canRedeem(now, nowS) ? 'exhausted' : now ? denyReason(now) : 'bad-token'
        await logWithRequest(req, { event: 'deny', grantId: existing.id, reason }, nowS)
        return { ok: false, reason }
      }
      if (!r.switched) {
        return {
          ok: true,
          grant: existing,
          auth: r.active,
          cookie: r.cookies[0]!,
          cookies: r.cookies,
          selection: r.selection,
          ...(r.pendingId ? { incoming: r.pendingId } : {}),
        }
      }
      const grant = (await store.byId(existing.id)) ?? existing
      if (r.minted) await logWithRequest(req, { event: 'redeem', grantId: grant.id, sessionSub: grantSub(grant.id) }, nowS, r.cookies)
      return { ok: true, grant, auth: grantAuth(grant), cookie: r.cookies[0]!, cookies: [...r.cookies, ...leftovers(req)], selection: r.selection }
    }
    const grant = await store.redeem(existing.id, nowS)
    if (!grant) {
      // The SQL guard failed. Re-read the row we already have to say *why*,
      // rather than making the store report it: `exhausted` is the residual
      // case, i.e. the guard failed for a reason the row can't otherwise show.
      const reason: RedeemFailure = canRedeem(existing, nowS) ? 'exhausted' : denyReason(existing)
      await logWithRequest(req, { event: 'deny', grantId: existing.id, reason }, nowS)
      return { ok: false, reason }
    }
    const ttlS = grant.sessionTtlS ?? sessionTtlS
    const cookie = cookieFor(req, await signSession(grantSub(grant.id), secret, nowMs, ttlS), ttlS)
    await logWithRequest(req, { event: 'redeem', grantId: grant.id, sessionSub: grantSub(grant.id) }, nowS, [cookie])
    return { ok: true, grant, auth: grantAuth(grant), cookie, cookies: [cookie, ...leftovers(req)] }
  }

  /**
   * Would this address be admitted, and with what scopes? A pure policy check —
   * no mint, no cookie, no log — so a flow can decide whether to *offer* sign-in
   * (e.g. whether to mail an email-code) without the side effects of `signIn`.
   */
  async function admits(email: string): Promise<string[] | null> {
    return policy(email)
  }

  /** Mint a session for an identity an IdP just vouched for. Null if policy denies. */
  async function signIn(
    email: string,
    req: Request,
    nowMs = Date.now(),
    proof?: EmailProof,
  ): Promise<{ auth: Auth; cookie: string; cookies: string[] } | null> {
    const nowS = sec(nowMs)
    const scopes = await policy(email)
    if (!scopes) {
      await logWithRequest(req, { event: 'deny', sessionSub: emailSub(email), reason: 'not-allowed' }, nowS)
      return null
    }
    // Retained mode adds the login to this browser and selects it, keeping its others. Either way an email sign-in's
    // session (or login) names its row, when the gate keeps them, so it can be revoked.
    const src = emailSignIns && proof ? proof.pendingId : undefined
    const cookies = [
      ...(retained
        ? await retained.signIn(req, email, nowMs, proof)
        : [cookieFor(req, await signSession(emailSub(email), secret, nowMs, sessionTtlS, { src }), sessionTtlS)]),
      ...leftovers(req),
    ]
    // `reason`: how, and which sign-in (the id `revokeSignIn` takes).
    const how = proof ? { reason: `${proof.kind}:${proof.pendingId}` } : {}
    await logWithRequest(req, { event: 'signin', sessionSub: emailSub(email), ...how }, nowS, cookies)
    const auth: Auth = { kind: 'sso', email, admin: ssoAdmin(email, scopes), scopes, subject: await subjectFor(email) }
    return { auth, cookie: cookies[0]!, cookies }
  }

  async function signOut(req: Request, auth: Auth | null = null, nowMs = Date.now()): Promise<string> {
    return (await signOutCookies(req, auth, nowMs))[0] ?? clearCookie({ name: cookieName, secure: isSecureRequest(req) })
  }

  /**
   * Sign out, as every `Set-Cookie` to send. Retained mode removes only the
   * active login from this browser (its others stay, and nothing else is
   * selected in its place), and needs the request's `X-OA-Selection-Context`:
   * a stale one throws `RetainedLoginError`.
   */
  async function signOutCookies(req: Request, auth: Auth | null = null, nowMs = Date.now()): Promise<string[]> {
    const cookies = [
      ...(retained ? await retained.signOut(req, nowMs) : [clearCookie({ name: cookieName, secure: isSecureRequest(req) })]),
      ...leftovers(req),
    ]
    // Signing out of an email sign-in revokes it, so a copy of the cookie is as signed out as this browser.
    if (!retained && emailSignIns) {
      const value = readCookie(req, cookieName)
      const inspected = value === null ? null : await inspectSessionClaims(value, secret, nowMs)
      if (inspected?.ok && inspected.claims.src !== undefined) await emailSignIns.revoke(inspected.claims.src, sec(nowMs))
    }
    await logWithRequest(
      req,
      { event: 'signout', sessionSub: auth?.kind === 'sso' ? emailSub(auth.email) : auth ? grantSub(auth.grant.id) : null },
      sec(nowMs),
    )
    return cookies
  }

  /**
   * The `Set-Cookie` that drops this gate's session cookie, with no sign-out
   * event: for the deny path, where the browser is still sending a cookie
   * whose grant was revoked or expired, or whose email was delisted. Left
   * alone it would ride every request until its own `Max-Age` ran out —
   * failing correctly, but noisily, and on the cookie's schedule not ours.
   */
  function expireCookie(req: Request): string {
    return clearCookie({ name: cookieName, secure: isSecureRequest(req) })
  }

  /**
   * Over https, host-only clears for this gate's cookies still held under their bare names, from before they were
   * `__Host-`. They're never read there (a sibling subdomain could have set them), but would otherwise ride every
   * request until their own `Max-Age`. Sent with a sign-in, a redemption and a sign-out.
   */
  function leftovers(req: Request): string[] {
    if (!isSecureRequest(req)) return []
    return [cookieName, ...(retained ? [retained.handleCookie] : [])]
      .filter(name => cookieWireName(name, true) !== name && readCookie(req, name, { hostPrefix: false }) !== null)
      .map(name => clearCookie({ name, hostPrefix: false }))
  }

  /**
   * Mint a share link. A `subject.avatar` that isn't already a copy (a profile
   * URL, handle, or image URL) is copied first — see `copyAvatar` — and throws
   * `InvalidImageError` before anything is written if it can't be.
   */
  async function mint(draft: NewGrant, nowMs = Date.now()): Promise<MintResult> {
    const nowS = sec(nowMs)
    if (draft.service && draft.email) throw new ServiceGrantEmailError()
    let subject = draft.subject ?? null
    if (subject?.avatar) {
      const { avatar, ...rest } = subject
      const copied = await copyAvatar(avatar)
      subject = copied ? { ...rest, avatar: copied.value } : rest
    }
    const token = generateToken()
    const grant: Grant = {
      id: generateId(),
      name: draft.name ?? null,
      note: draft.note ?? null,
      subject,
      email: draft.email ?? null,
      scopes: draft.scopes,
      maxRedeems: draft.maxRedeems ?? null,
      redeems: 0,
      expiresAt: draft.expiresAt ?? null,
      sessionTtlS: draft.sessionTtlS ?? null,
      createdAt: nowS,
      createdBy: draft.createdBy,
      disabledAt: null,
      revokedAt: null,
      expiryEndsSessions: draft.expiryEndsSessions ?? true,
      sessionsInvalidBefore: null,
      firstUsedAt: null,
      lastUsedAt: null,
      service: draft.service ?? false,
      anon: draft.anon ?? false,
      kept: false,
    }
    const tokenHash = await hashToken(token)
    await store.insert(grant, tokenHash)
    if (draft.keepToken ?? keepTokens) {
      if (await store.keepToken(grant.id, tokenHash, await sealToken(token, grant.id, tokenSecret))) grant.kept = true
    }
    // Without this the timeline starts at `redeem`, so "who handed this link
    // out" is only recoverable from `grants.created_by` — not from the log an
    // admin would actually read, and not at all once the grant is deleted.
    // `createdBy` is free-form (an admin email, but `policy` for auto-grants),
    // so only email actors get a `sub`; the rest are identified by `grantId`.
    await log({
      ts: nowS,
      event: 'mint',
      grantId: grant.id,
      sessionSub: isEmailish(grant.createdBy) ? emailSub(grant.createdBy) : null,
      reason: isEmailish(grant.createdBy) ? null : grant.createdBy,
    })
    return { grant, token }
  }

  function requestStore(): RequestStore {
    if (!opts.requests) throw new Error('request-access is not configured: pass `requests` to createGate')
    return opts.requests
  }

  /** Mint the grant an approval delivers, and hand it to `notify` with its token. */
  async function grantFor(request: AccessRequest, scopes: string[], createdBy: string, nowMs: number) {
    const { expiresInS = null, maxRedeems = null, sessionTtlS = null } = opts.approvalGrant ?? {}
    return mint(
      {
        name: request.name ?? subjectName(request.subject) ?? request.email,
        // The whole point of collecting a name at request time: the minted
        // grant knows a person, so the watermark and chip say "Bob Smith".
        subject: request.subject,
        note: request.note,
        email: request.email,
        scopes,
        maxRedeems,
        expiresAt: expiresInS === null ? null : sec(nowMs) + expiresInS,
        sessionTtlS,
        createdBy,
      },
      nowMs,
    )
  }

  async function requestAccess(
    input: { email: string; name?: string | null; note?: string | null; subject?: Subject | null },
    req: Request,
    nowMs = Date.now(),
  ): Promise<RequestAccessResult> {
    const requests = requestStore()
    const nowS = sec(nowMs)
    const email = input.email.trim().toLowerCase()
    if (!isEmailish(email)) return { status: 'invalid' }

    const limits = { ...DEFAULT_RATE_LIMIT, ...opts.rateLimit }
    const meta = await requestMeta(req, secret)
    const since = nowS - limits.windowS
    const [byEmail, byIp] = await Promise.all([
      requests.countSince(since, { email }),
      meta.ipHash ? requests.countSince(since, { ipHash: meta.ipHash }) : Promise.resolve(0),
    ])
    if (byEmail >= limits.perEmail || byIp >= limits.perIp) return { status: 'rate-limited' }

    // A re-visit should show "pending", not queue a second row for an admin.
    const open = await requests.pendingByEmail(email)
    if (open) return { status: 'pending', request: open }

    const autoScopes = await policy(email)
    const request: AccessRequest = {
      id: generateId(),
      email,
      name: input.name?.trim() || null,
      subject: input.subject ?? null,
      note: input.note?.trim() || null,
      createdAt: nowS,
      status: autoScopes ? 'auto' : 'pending',
      decidedAt: autoScopes ? nowS : null,
      decidedBy: autoScopes ? 'policy' : null,
      grantId: null,
    }

    if (autoScopes) {
      const { grant, token } = await grantFor(request, autoScopes, 'policy', nowMs)
      request.grantId = grant.id
      await requests.insert(request, meta.ipHash)
      await log({ ts: nowS, ...meta, event: 'request', grantId: grant.id, sessionSub: emailSub(email) })
      await notify({ kind: 'access-granted', request, grant, token })
      return { status: 'auto', request, grant, token }
    }

    await requests.insert(request, meta.ipHash)
    await log({ ts: nowS, ...meta, event: 'request', sessionSub: emailSub(email) })
    const decision = opts.decisionLinks
      ? await mintDecisionTokens(request.id, opts.secret, nowMs, opts.decisionLinks.ttlS ?? DEFAULT_DECISION_TTL_S)
      : undefined
    await notify({ kind: 'access-requested', request, decision })
    return { status: 'pending', request }
  }

  /** Approve a pending request: mint a grant bound to its email and deliver it. */
  async function approveRequest(
    id: string,
    approvedBy: string,
    override: { scopes?: string[] } = {},
    nowMs = Date.now(),
  ): Promise<{ request: AccessRequest; grant: Grant; token: string } | null> {
    const requests = requestStore()
    const nowS = sec(nowMs)
    const existing = await requests.byId(id)
    if (!existing || existing.status !== 'pending') return null
    const scopes = override.scopes ?? opts.approvalGrant?.scopes ?? []
    const { grant, token } = await grantFor(existing, scopes, approvedBy, nowMs)
    const request = await requests.decide(id, { status: 'approved', decidedBy: approvedBy, grantId: grant.id, nowS })
    if (!request) {
      // Another admin decided it in between; don't leave the grant usable.
      await store.revoke(grant.id, nowS)
      return null
    }
    await notify({ kind: 'access-granted', request, grant, token })
    return { request, grant, token }
  }

  async function denyRequest(id: string, deniedBy: string, nowMs = Date.now()): Promise<AccessRequest | null> {
    const request = await requestStore().decide(id, {
      status: 'denied',
      decidedBy: deniedBy,
      grantId: null,
      nowS: sec(nowMs),
    })
    if (request) await notify({ kind: 'access-denied', request })
    return request
  }

  /**
   * Resolve a decision link. The whole state machine, in one place.
   *
   * `commit` is the GET/POST split, and it is load-bearing rather than
   * stylistic: mail scanners fetch every URL in a message, so a read-only
   * `commit: false` pass is what stops Outlook Safe Links from approving
   * requests on an admin's behalf.
   *
   * Kept a plain function returning a plain view so a Slack action handler is a
   * thin caller rather than a second copy of these rules.
   */
  async function decide(
    token: string,
    o: { commit?: boolean; actor?: string | null; nowMs?: number } = {},
  ): Promise<DecisionView> {
    const cfg = opts.decisionLinks
    if (!cfg) return { kind: 'invalid' }
    const nowMs = o.nowMs ?? Date.now()
    const parsed = await readDecisionToken(token, opts.secret, nowMs)
    if (!parsed) return { kind: 'invalid' }
    const { verb, requestId } = parsed

    const requests = requestStore()
    const request = await requests.byId(requestId)
    if (!request) return { kind: 'invalid' }
    if (!o.commit) return { kind: 'confirm', verb, request, token }
    if (cfg.requireAuth && !o.actor) return { kind: 'unauthorized', token }

    const actor = o.actor ?? EMAIL_LINK_ACTOR
    const nowS = sec(nowMs)

    // Lost a race, or clicked a verb this mode won't honour. Either way the
    // answer is the same: show what happened, change nothing.
    const settled = async (): Promise<DecisionView> => {
      const fresh = await requests.byId(requestId)
      return fresh ? { kind: 'already', verb, request: fresh } : { kind: 'invalid' }
    }

    if (request.status === 'pending') {
      if (verb === 'approve') {
        const done = await approveRequest(requestId, actor, {}, nowMs)
        return done ? { kind: 'decided', verb, request: done.request, reversed: false } : settled()
      }
      const done = await denyRequest(requestId, actor, nowMs)
      return done ? { kind: 'decided', verb, request: done, reversed: false } : settled()
    }

    if (!mayReverse(request, verb, cfg.reversal ?? 'first-wins', cfg.reversalWindowS ?? DEFAULT_REVERSAL_WINDOW_S, nowS))
      return { kind: 'already', verb, request }

    if (verb === 'approve') {
      // Mint before the compare-and-swap, revoke if the swap loses — the same
      // ordering `approveRequest` uses, for the same reason: a grant that
      // nothing points at must not stay usable.
      const scopes = opts.approvalGrant?.scopes ?? []
      const { grant, token: fresh } = await grantFor(request, scopes, actor, nowMs)
      const updated = await requests.reverse(requestId, {
        from: request.status,
        status: 'approved',
        decidedBy: actor,
        grantId: grant.id,
        nowS,
      })
      if (!updated) {
        await store.revoke(grant.id, nowS)
        return settled()
      }
      await notify({ kind: 'access-granted', request: updated, grant, token: fresh })
      return { kind: 'decided', verb, request: updated, reversed: true }
    }

    const updated = await requests.reverse(requestId, {
      from: request.status,
      status: 'denied',
      decidedBy: actor,
      // Kept, not cleared: which grant was minted is the useful half of the
      // audit trail once it has been taken back.
      grantId: request.grantId,
      nowS,
    })
    if (!updated) return settled()
    // The reversal that matters. By now the approve has already mailed a working
    // link, so flipping a status column without revoking would leave the grant
    // live and the page claiming otherwise.
    if (request.grantId) await revoke(request.grantId, nowMs)
    await notify({ kind: 'access-denied', request: updated })
    return { kind: 'decided', verb, request: updated, reversed: true }
  }

  async function revoke(id: string, nowMs = Date.now()): Promise<boolean> {
    const nowS = sec(nowMs)
    const ok = await store.revoke(id, nowS)
    if (ok) await log({ ts: nowS, event: 'revoke', grantId: id })
    return ok
  }

  /**
   * Revoke an email sign-in, as `revoke` does a share link: the session its link or code minted ends on its next
   * request, and the link, if still unused, can't be used. `id` is the sign-in's (`pending_auth`) id, which the access
   * log's `signin` event gives (`reason`: `link:<id>` or `code:<id>`). False if there's no such sign-in or it was
   * already revoked. Needs `emailSignIns`.
   */
  /**
   * The `ref` an email sign-in was started with (`emailCodeAuth`'s `start`), handed back once, for finishing what the
   * visitor staged before verifying. Only to the session that sign-in minted, and only if it finished in the browser
   * that asked for it (a sign-in finished elsewhere voids its ref); null for a second call, a revoked sign-in, any
   * other session, or a share link. Needs `emailSignIns`.
   */
  async function consumeRef(req: Request, signInId: string, nowMs = Date.now()): Promise<{ ref: string } | null> {
    if (!emailSignIns?.spendRef) throw new Error('consumeRef: the gate has no `emailSignIns` store that keeps refs')
    const r = await authenticateResult(req, nowMs, { logView: false })
    if (!r.auth || r.signInId !== signInId) return null
    const ref = await emailSignIns.spendRef(signInId, sec(nowMs))
    return ref === null ? null : { ref }
  }

  async function revokeSignIn(id: string, nowMs = Date.now()): Promise<boolean> {
    if (!emailSignIns) throw new Error('revokeSignIn: the gate has no `emailSignIns` store')
    const nowS = sec(nowMs)
    const row = await emailSignIns.revoke(id, nowS)
    if (row) await log({ ts: nowS, event: 'revoke', sessionSub: emailSub(row.email), reason: `signin:${id}` })
    return row !== null
  }

  /**
   * Re-key a share link. Mints a new token, swaps `token_hash` on the *same*
   * grant row — subject, scopes, expiry, and audit history all intact — and
   * returns the raw token once (like `mint`). The old `?key=` link stops
   * working on its next redemption.
   *
   * By default sessions already minted from the old link keep working — the
   * routine "shared too broadly, re-key it" case; `revoke` remains the terminal
   * option. Pass `endSessions: true` for the compromise case ("the link
   * leaked, boot whoever's inside"): it stamps a session epoch so every session
   * minted before now is rejected on its next request, without revoking the
   * grant — the freshly issued token still mints working sessions.
   *
   * Null if the grant does not exist or is revoked (revocation is terminal).
   */
  async function rotate(
    id: string,
    { endSessions = false, keepToken }: { endSessions?: boolean; keepToken?: boolean } = {},
    nowMs = Date.now(),
  ): Promise<MintResult | null> {
    const nowS = sec(nowMs)
    const token = generateToken()
    const tokenHash = await hashToken(token)
    // A kept key stays kept across a rotation (the new one replaces it), unless the caller says otherwise.
    const keep = keepToken ?? (await store.byId(id))?.kept ?? false
    let grant = await store.rotate(id, tokenHash, endSessions ? nowS : null)
    if (!grant) return null
    if (keep && (await store.keepToken(id, tokenHash, await sealToken(token, id, tokenSecret)))) grant = { ...grant, kept: true }
    await log({ ts: nowS, event: 'rotate', grantId: id, reason: endSessions ? 'end-sessions' : null })
    return { grant, token }
  }

  /**
   * A kept link's key, for staff to copy the link again; null when none is kept (or it no longer opens, or no longer
   * matches the link's hash). Every read is logged.
   */
  async function revealToken(id: string, actor: string | null = null, nowMs = Date.now()): Promise<string | null> {
    const kept = await store.keptToken(id)
    if (!kept) return null
    const token = await openToken(kept.tokenEnc, id, tokenSecret)
    if (token === null || (await hashToken(token)) !== kept.tokenHash) return null
    await log({ ts: sec(nowMs), event: 'reveal', grantId: id, sessionSub: actor && isEmailish(actor) ? emailSub(actor) : null })
    return token
  }

  /**
   * Keep an existing link's key, pasted by staff, without rotating it (links already sent keep working). False unless
   * it is that link's current key and the link isn't revoked. `null` forgets a kept key.
   */
  async function keepToken(id: string, token: string | null, actor: string | null = null, nowMs = Date.now()): Promise<boolean> {
    const current = token === null ? (await store.keptToken(id))?.tokenHash : await hashToken(token)
    if (!current) return token === null
    const ok = await store.keepToken(id, current, token === null ? null : await sealToken(token, id, tokenSecret))
    if (ok) {
      await log({
        ts: sec(nowMs), event: 'keep', grantId: id, reason: token === null ? 'forget' : null,
        sessionSub: actor && isEmailish(actor) ? emailSub(actor) : null,
      })
    }
    return ok
  }

  /**
   * Stop handing out new sessions, without touching the people already inside.
   * The softer half of `revoke`, and the reversible one — which is why it is
   * worth having: an admin who suspects a link has leaked can stop the bleeding
   * without logging out the person legitimately reading the page.
   */
  async function disable(id: string, nowMs = Date.now()): Promise<boolean> {
    const nowS = sec(nowMs)
    const ok = await store.setDisabled(id, nowS)
    if (ok) await log({ ts: nowS, event: 'disable', grantId: id })
    return ok
  }

  /** Undo `disable`. Does not resurrect a revoked link — revocation is final. */
  async function enable(id: string, nowMs = Date.now()): Promise<boolean> {
    const nowS = sec(nowMs)
    const ok = await store.setDisabled(id, null)
    if (ok) await log({ ts: nowS, event: 'enable', grantId: id })
    return ok
  }

  /**
   * Change a link's terms after minting. There is no reason expiry, redemption
   * cap or session TTL should be immutable — an admin extending a deadline
   * shouldn't have to mint a second link and re-send it.
   *
   * `sessionTtlS` is the exception worth knowing about: it is baked into the
   * cookie at redeem time, so changing it only affects future redemptions.
   *
   * Binding an `email` (or clearing it) likewise applies to the holder's
   * existing session on its next request: no new link, nothing re-sent. So do
   * new `scopes`.
   *
   * The holder's name and face apply on their next request: a grant session
   * re-reads its grant every time. A new `avatar` is copied first (throwing
   * `InvalidImageError` as `mint` does), and a replaced stored asset is
   * dropped only once the new subject is written.
   */
  async function update(
    id: string,
    edit: GrantEdit,
    nowMs = Date.now(),
    /** Further keys for the audit reason, for what the caller did alongside (the route's `allowlist`). */
    alsoLogged: string[] = [],
  ): Promise<Grant | null> {
    const nowS = sec(nowMs)
    const { subjectName: name, avatar, ...patch }: GrantPatch & GrantEdit = edit
    let prior: Subject | null = null
    let priorEmail: string | null = null
    let priorScopes: string[] | null = null
    if ('email' in edit || 'scopes' in edit || 'service' in edit) {
      const existing = await store.byId(id)
      if (!existing) return null
      priorEmail = existing.email
      priorScopes = existing.scopes
      const service = 'service' in edit ? !!edit.service : existing.service
      const email = 'email' in edit ? (edit.email ?? null) : existing.email
      if (service && email) throw new ServiceGrantEmailError()
    }
    if ('subjectName' in edit || 'avatar' in edit) {
      const existing = await store.byId(id)
      if (!existing) return null
      prior = existing.subject
      const subject: Subject = { ...existing.subject }
      if ('subjectName' in edit) {
        const clean = cleanSubject({ name })?.name
        if (clean) subject.name = clean
        else delete subject.name
      }
      if ('avatar' in edit) {
        const copied = avatar ? await copyAvatar(avatar) : null
        if (copied) subject.avatar = copied.value
        else delete subject.avatar
      }
      patch.subject = Object.keys(subject).length ? subject : null
    }
    const grant = await store.update(id, patch)
    // Logged because changing a link's terms is exactly the sort of thing the
    // ledger exists to show: "who extended this, and when".
    // A rebind also names the address it replaced, and a scope change both sets,
    // so "whose link was this" and "who could see what" stay answerable.
    const keys = [...Object.keys(edit), ...alsoLogged].sort().join(',')
    const rebound = priorEmail !== null && edit.email != null && edit.email !== priorEmail
    const rescoped = priorScopes !== null && edit.scopes !== undefined && formatScopes(priorScopes) !== formatScopes(edit.scopes)
    const reason = [keys, rebound && `was ${priorEmail}`, rescoped && `scopes ${formatScopes(priorScopes!)} -> ${formatScopes(edit.scopes!)}`]
      .filter(Boolean)
      .join('; ')
    if (grant) await log({ ts: nowS, event: 'update', grantId: id, reason: reason || null })
    const priorAsset = assetId(prior?.avatar)
    if (grant && priorAsset && assets && priorAsset !== assetId(grant.subject?.avatar)) {
      await assets.del(priorAsset).catch(() => {})
    }
    return grant
  }

  /**
   * The email a profile is keyed by: an SSO principal, or an email-bound grant.
   * None for an `anon` link: its holder mustn't learn which person staff bound it to.
   */
  function principalEmail(auth: Auth): string | null {
    return auth.kind === 'sso' ? auth.email : holderIdentity(auth.grant).email
  }

  /**
   * Who may edit their own profile. An SSO principal authenticated as
   * themselves, always. A grant session only when the app opted in *and* the
   * link is email-bound — an anonymous or forwarded link has no verified
   * principal, which is the "forwarding manufactures identities" hazard.
   */
  function mayEditProfile(auth: Auth): boolean {
    if (auth.kind === 'sso') return true
    return allowGrantSelfEdit && principalEmail(auth) !== null
  }

  /** The caller's own profile, or null. Never reads another principal's row. */
  async function getProfile(auth: Auth): Promise<Profile | null> {
    if (!profiles) return null
    const email = principalEmail(auth)
    return email ? profiles.get(email) : null
  }

  /**
   * Copy an avatar server-side and return what to store: a `data:` URI, or an
   * `asset://` ref when an `AssetStore` is bound. `null` when the source simply
   * has no face (a Gravatar 404, a profile with no picture). Throws
   * `InvalidImageError` with an admin-readable reason otherwise.
   *
   * A value that is already a copy (`data:`/`asset://`) is re-validated, not
   * trusted: a `data:` URI is how a preview round-trips from the browser.
   */
  async function copyAvatar(
    source: AvatarRef | string,
  ): Promise<{ value: string; src: AvatarRefKind } | null> {
    if (typeof source === 'string' && assetId(source)) {
      if (!assets || !(await assets.get(assetId(source)!))) throw new InvalidImageError('no such stored avatar')
      return { value: source, src: 'upload' }
    }
    const ref = typeof source === 'string' ? parseAvatarRef(source) : source
    const img = await fetchAvatarBytes(ref)
    if (!img) return null
    const value = assets ? assetUri(await assets.put(img.bytes, img.type)) : bytesToDataUri(img.type, img.bytes)
    return { value, src: img.source ?? ref.kind }
  }

  /** `fetchAvatar` with this gate's timeout, and its storage byte cap unless overridden: the bytes, not yet stored. */
  function fetchAvatarBytes(ref: AvatarRef, { maxBytes, allowSvg }: { maxBytes?: number; allowSvg?: boolean } = {}) {
    return fetchAvatar(ref, {
      maxBytes: maxBytes ?? (assets ? avatarMaxBytes : MAX_INLINE_AVATAR_BYTES),
      ...(allowSvg ? { allowSvg } : {}),
      fetch: avatarFetchTimeoutMs > 0 ? withTimeout(fetchImpl, avatarFetchTimeoutMs) : fetchImpl,
    })
  }

  async function resolveAvatarInput(
    input: Exclude<AvatarInput, null | undefined>,
    email: string,
  ): Promise<{ value: string; src: AvatarRefKind }> {
    const ref: AvatarRef | string =
      'upload' in input ? { kind: 'upload', bytes: input.upload } : 'ref' in input ? input.ref : { kind: 'gravatar', email }
    const copied = await copyAvatar(ref)
    if (!copied) throw new InvalidImageError('gravatar' in input ? 'no Gravatar for your address' : 'no avatar found there')
    return copied
  }

  /**
   * Set the caller's own display name and/or avatar. Only an authenticated self
   * may write, and only their own row. The avatar is always *copied* here — a
   * live third-party URL is never persisted, so rendering a profile never phones
   * a third party.
   */
  async function putProfile(auth: Auth, input: ProfileInput, nowMs = Date.now()): Promise<PutProfileResult> {
    if (!profiles) return { ok: false, reason: 'unconfigured' }
    if (!mayEditProfile(auth)) return { ok: false, reason: 'forbidden' }
    const email = principalEmail(auth)
    if (!email) return { ok: false, reason: 'forbidden' }
    const nowS = sec(nowMs)
    const existing = await profiles.get(email)
    if (existing && profileMinEditIntervalS > 0 && nowS - existing.updatedAt < profileMinEditIntervalS) {
      return { ok: false, reason: 'rate-limited' }
    }

    const name = 'name' in input ? cleanName(input.name) : (existing?.name ?? null)

    let avatar = existing?.avatar ?? null
    // No word on the avatar is no decision about it: a first save stays open to
    // the sign-in seed, and only `avatar: null` below is a removal.
    let avatarSrc = existing ? existing.avatarSrc : AVATAR_SEED_PENDING
    if (input.avatar !== undefined) {
      if (input.avatar === null) {
        avatar = null
        avatarSrc = null
      } else {
        try {
          const resolved = await resolveAvatarInput(input.avatar, email)
          avatar = resolved.value
          avatarSrc = resolved.src
        } catch (e) {
          const detail = e instanceof InvalidImageError ? e.message : 'invalid avatar'
          return { ok: false, reason: 'invalid-avatar', detail }
        }
      }
    }

    const profile: Profile = { email, name, avatar, avatarSrc, updatedAt: nowS }
    await profiles.put(profile)
    // Replaced or cleared: drop the prior asset so the store doesn't accrete
    // orphans — only now, so a failed copy leaves the old face intact.
    const priorAsset = assetId(existing?.avatar)
    if (priorAsset && assets && priorAsset !== assetId(avatar)) await assets.del(priorAsset).catch(() => {})
    return { ok: true, profile }
  }

  /**
   * Seed the profile for a just-signed-in SSO principal from the IdP's claims —
   * the name and face Google already verified, so the board isn't initials-only
   * until each member happens to open `ProfilePanel`. Best-effort and system-
   * sourced: it bypasses the self-edit rate limit, never overrides a self-set
   * profile, and a failed/slow picture fetch degrades to name-only rather than
   * breaking or stalling sign-in. No-op without a profile store. Returns the
   * resulting `Subject` (via `subjectFor`) so a caller could reissue if it
   * wanted — though it needn't: the subject is re-derived per request, so
   * awaiting this before responding already puts it on the first `/whoami`.
   *
   * See specs/done/oidc-profile-seed.md §1 for the "seed only when no row
   * exists" provenance rule and the optional refresh-on-login extension, and
   * specs/done/broker-picture-claim.md and specs/done/imported-photo-fallback.md
   * for the one exception: a row nobody has set a photo on (`AVATAR_SEED_PENDING`)
   * is still filled, for the avatar alone.
   */
  async function seedProfileFromClaims(
    email: string,
    claims: { name?: string; given_name?: string; family_name?: string; picture?: string; oa_slack_emoji?: unknown },
    nowMs = Date.now(),
  ): Promise<Subject | null> {
    if (!profiles) return null
    await seedNameAndFace(email, claims, nowMs)
    // The broker's emoji is the broker's: copied on every sign-in, so a changed or removed mapping lands here at the
    // next one. Only when the claim is there at all (a Google sign-in carries none, and mustn't clear it); `null`
    // clears. An invalid value is ignored rather than stored.
    if ('oa_slack_emoji' in claims && profiles.setSlackEmoji) {
      const emoji = claims.oa_slack_emoji === null ? null : normalizeSlackEmoji(claims.oa_slack_emoji)
      const current = (await profiles.get(email))?.slackEmoji ?? null
      if ((claims.oa_slack_emoji === null || emoji !== null) && emoji !== current) await profiles.setSlackEmoji(email, emoji)
    }
    return subjectFor(email)
  }

  async function seedNameAndFace(
    email: string,
    claims: { name?: string; given_name?: string; family_name?: string; picture?: string },
    nowMs: number,
  ): Promise<void> {
    if (!profiles) return
    // A self-set profile (or an earlier seed that got a photo) outranks the IdP:
    // the first sign-in for an email with no row seeds; after that, only a row
    // still marked as waiting for a photo is touched.
    const existing = await profiles.get(email)
    if (existing && existing.avatarSrc !== AVATAR_SEED_PENDING) return
    // The IdP's own display name, in the order and form the person uses; the
    // given/family pair only when that's all the IdP sent.
    const seededName = cleanName(claims.name ?? [claims.given_name, claims.family_name].filter(Boolean).join(' '))

    let avatar: string | null = null
    if (claims.picture && isSafeAvatarUrl(claims.picture)) {
      // Copy the Google `picture` — never persist the live
      // `lh3.googleusercontent.com` URL, which would leak "this person opened
      // this page" to Google on every render. `copyAvatar` is bounded by
      // `avatarFetchTimeoutMs`: the host is third-party and on the login path.
      avatar = (await copyAvatar({ kind: 'url', url: claims.picture }).catch(() => null))?.value ?? null
    }

    if (existing) {
      // Re-read: the copy took a while, and a choice made during it wins. The
      // name stays, and `updatedAt` too, since it's the self-edit throttle's basis;
      // except on a row made ahead of sign-in for its emoji (`updatedAt` 0, never
      // edited), which has no name yet.
      const current = await profiles.get(email)
      if (current?.avatarSrc === AVATAR_SEED_PENDING) {
        const name = current.updatedAt === 0 && current.name === null ? seededName : current.name
        if (avatar) await profiles.put({ ...current, name, avatar, avatarSrc: 'url' })
        else if (name !== current.name) await profiles.put({ ...current, name })
      } else if (avatar && assets && assetId(avatar)) await assets.del(assetId(avatar)!).catch(() => {})
      return
    }

    const profile: Profile = { email, name: seededName, avatar, avatarSrc: avatar ? 'url' : AVATAR_SEED_PENDING, updatedAt: sec(nowMs) }
    await profiles.put(profile)
  }

  /** The JSON an app hands its frontend. Never includes tokens or hashes. */
  function whoami(auth: Auth): Whoami {
    return auth.kind === 'sso'
      ? { kind: 'sso' as const, email: auth.email, admin: auth.admin, scopes: auth.scopes, subject: auth.subject }
      : {
          kind: 'grant' as const,
          // The grant id, so a recipient's UI can name the session it is in —
          // it is not a secret (the token is), and without it a link session
          // has no identifier a person can quote back to an admin.
          id: auth.grant.id,
          // Not `grant.name`: the memo is the minter's, and this goes to whoever holds the link.
          ...holderIdentity(auth.grant),
          scopes: auth.scopes,
          admin: false,
          expiresAt: auth.grant.expiresAt,
          ...(auth.grant.anon ? { anon: true as const } : {}),
        }
  }

  return {
    authenticate,
    authenticateResult,
    unauthenticated,
    redeem,
    signIn,
    admits,
    signOut,
    signOutCookies,
    expireCookie,
    /** Retained-login operations (accounts, switching, sign-out-all, `checkMutation`), or null when off. */
    retained,
    mint,
    revoke,
    revokeSignIn,
    consumeRef,
    /** The email sign-ins (`emailSignIns`), or undefined when the gate doesn't keep them. */
    emailSignIns,
    rotate,
    revealToken,
    keepToken,
    /** The share-link parameter new links use (the first `keyParam`). */
    keyParam: keyParams[0]!,
    /** Every share-link parameter accepted, new links' first. */
    keyParams,
    /** The share-link key this URL presents (under any accepted `keyParam`), or null. */
    presentedKey,
    /** What a preview bot is shown for this link (`linkPreview`, or the host). */
    previewResponse,
    /** The link-preview agents this gate recognizes (`previewBots`). */
    previewBots,
    /**
     * Log that a link previewer or mail scanner (`bot`: which) fetched a sign-in link for `email`, and nothing was
     * signed in: a `preview` event, like a share link's.
     */
    async logPreview(req: Request, email: string, bot: string, nowMs = Date.now()): Promise<void> {
      await logWithRequest(req, { event: 'preview', sessionSub: emailSub(email), reason: bot }, sec(nowMs))
    },
    /**
     * The whole `?key=` step for a page request: null without a key (or when it's refused: show your own "this link
     * isn't active"); otherwise the response to send (the redirect that drops the key and sets the session, the
     * preview card, staff kept as themselves, or a cleared link session).
     */
    async handleKeyParam(req: Request, nowMs = Date.now()): Promise<Response | null> {
      const key = presentedKey(new URL(req.url))
      if (key === null) return null
      const res = await redeem(key, req, nowMs)
      if (res.ok) return dropKey(req, res.cookies)
      return 'response' in res ? res.response : null
    },
    disable,
    enable,
    update,
    logView,
    whoami,
    getProfile,
    /** An address's name and face from its profile, or null: what an identity provider puts in `name`/`picture`. */
    subjectFor,
    putProfile,
    seedProfileFromClaims,
    setSlackEmoji,
    copyAvatar,
    fetchAvatar: fetchAvatarBytes,
    /** The bytes behind an `asset://` avatar, for serving; null without an asset store. */
    getAsset: (id: string) => (assets ? assets.get(id) : Promise.resolve(null)),
    isAdmin,
    adminScope,
    cookieName,
    /**
     * The HMAC key, for adapters that need to sign something alongside a
     * session — the OIDC adapter's `state`, say. Not a widening of exposure:
     * anyone holding this object can already `signIn` as any address.
     */
    secret,
    requestAccess,
    approveRequest,
    denyRequest,
    decide,
    list: (o?: GrantListOpts) => store.list(o),
    byId: (id: string) => store.byId(id),
    listRequests: (o?: RequestListOpts) => requestStore().list(o),
  }
}

export type Gate = ReturnType<typeof createGate>

export { ALL_SCOPES }
