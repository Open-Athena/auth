/**
 * The access log. `authenticate()` runs on every gated request, so it is the
 * natural single emit point — and "who viewed what" then joins to `grants`
 * natively instead of across two systems (see specs/share-links-and-audit.md §4).
 *
 * Volume control is two-tier: auth-lifecycle events (`mint`/`redeem`/`deny`/
 * `revoke`/`request`/`signin`/`signout`) always log; `view` events are deduped
 * per (session, path, hour) by the adapter, and are off by default.
 */
import { hashIp } from './tokens.js'

export type AccessEventKind =
  | 'mint'
  | 'redeem'
  | 'deny'
  | 'disable'
  | 'enable'
  | 'update'
  | 'revoke'
  | 'rotate'
  /** Staff fetched a kept link key (`gate.revealToken`). */
  | 'reveal'
  /** A link-preview bot or mail scanner fetched a share link or an email sign-in link (`reason`: which); nothing was redeemed or signed in. */
  | 'preview'
  /** A signed-in staff member opened a share link: their session was kept, nothing redeemed (`sessionSub`: who). */
  | 'staff-click'
  /** Staff kept an existing link's key (`gate.keepToken`), or forgot it (`reason: 'forget'`). */
  | 'keep'
  | 'request'
  | 'view'
  | 'signin'
  | 'signout'

export interface AccessEvent {
  ts: number // epoch seconds
  event: AccessEventKind
  grantId?: string | null
  sessionSub?: string | null
  /**
   * Which browser: a keyed hash of its session cookie, or of its network and user agent when it presented a key
   * instead. Views and repeat denies dedupe per (event, session, browser, path, hour), so two people on one share link
   * each get a row.
   */
  sid?: string | null
  path?: string | null
  status?: number | null
  /** HMAC of the client IP — correlate sessions without retaining addresses. */
  ipHash?: string | null
  ua?: string | null
  country?: string | null
  /** Where and on what network the client is, from Cloudflare's `request.cf`: enough to tell "the person I sent it to" from "someone else", without keeping an address. */
  city?: string | null
  region?: string | null
  /** The client's network operator (`cf.asOrganization`), e.g. "Comcast" or "Amazon.com". */
  asOrg?: string | null
  referer?: string | null
  /**
   * Event detail. On `deny`: `expired`, `revoked`, `disabled`, `exhausted`,
   * `bad-token`, `not-allowed`. On `mint`: the actor, when it isn't an email
   * (`policy`) and so can't be a `sessionSub`. On `update`: the comma-separated
   * field names that changed, so the ledger shows *what* was altered. On an
   * email `signin`: how, and which sign-in (`link:<id>` or `code:<id>`, the id
   * `gate.revokeSignIn` takes); on its `revoke`, `signin:<id>`.
   */
  reason?: string | null
}

export interface AuditSink {
  log(event: AccessEvent): Promise<void>
}

/** Drops everything. The default when an app hasn't wired a store. */
export const nullAudit: AuditSink = { log: async () => {} }

export interface RequestMeta {
  path: string
  ipHash: string | null
  ua: string | null
  country: string | null
  city: string | null
  region: string | null
  asOrg: string | null
  referer: string | null
}

/** The slice of Cloudflare's `request.cf` that gets logged. */
interface CfLocation {
  city?: string
  region?: string
  asOrganization?: string
}

/**
 * Pull the loggable request metadata. The address and country come from
 * headers, which CF populates (`CF-Connecting-IP`/`CF-IPCountry`) and other
 * runtimes can set. City, region and network come from `request.cf` and are
 * null off Cloudflare.
 */
export async function requestMeta(req: Request, ipSecret: string): Promise<RequestMeta> {
  const h = req.headers
  const cf = (req as Request & { cf?: CfLocation }).cf
  const ip = h.get('CF-Connecting-IP') ?? h.get('X-Forwarded-For')?.split(',')[0]?.trim() ?? null
  return {
    path: new URL(req.url).pathname,
    ipHash: ip ? await hashIp(ip, ipSecret) : null,
    ua: h.get('User-Agent'),
    country: h.get('CF-IPCountry'),
    city: cf?.city || null,
    region: cf?.region || null,
    asOrg: cf?.asOrganization || null,
    referer: h.get('Referer'),
  }
}
