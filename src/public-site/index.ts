/**
 * `@open-athena/auth/public-site`: a public site's visits and client errors, kept in its own D1 and posted to Slack
 * (one thread per visit), with no per-site design work. One server mount and one client call:
 *
 *   const telemetry = publicSiteTelemetry({ db: env.DB, origin: 'https://hbt.hccs.dev', secret: env.TELEMETRY_SECRET,
 *     slack: { token: env.SLACK_BOT_TOKEN, channel: env.TELEMETRY_CHANNEL }, admin: brokerAdmin({ … }) })
 *   // fetch:      (await telemetry.fetch(req, ctx)) ?? site(req)
 *   // scheduled:  ctx.waitUntil(telemetry.scheduled())
 *
 *   bootSessionLog({ build })                                  // `/session-log/client`
 *   createRoot(el, rootErrorHandlers())
 *
 * It is the session log (`/session-log`) and the activity feed (`/activity`) with a public site's defaults: logging on
 * with no switch to flip, anonymous visitors (`visitorOf`), errors fingerprinted and capped across visits, a Slack
 * ceiling, a per-client ingest limit, and admin pages behind the org's broker (`brokerAdmin`). Apply
 * `migrations/public-site/` (the session-log and activity tracks plus the rate table, in one directory).
 *
 * A bad config never takes the site down: each problem is logged once per isolate and shown on the admin pages, and
 * what it affects is off (no Slack token: visits are kept but not posted). Nothing here throws into the site's own
 * routes: a failure on a telemetry path is a 500 there, and any other path is the site's.
 */
import { activityFeed, CAP_PER_FINGERPRINT, CAP_WINDOW_S, sessionLogActivity } from '../activity/index.js'
import { slackActivitySink } from '../activity/slack.js'
import { activityRoutes } from '../activity/routes.js'
import type { ActivityKinds, ActivitySink } from '../activity/types.js'
import { d1ActivityStore } from '../adapters/d1-activity.js'
import { d1SessionLogStore } from '../adapters/d1-session-log.js'
import type { AppEvents } from '../core/session-log-shape.js'
import { sessionLogRoutes, type SessionLogCtx, type SessionLogWho } from '../session-log/index.js'
import type { AdminAccess } from './admin.js'
import { telemetryPages } from './pages.js'
import { d1Throttle, type RateLimitBinding, type Visitor, visitorOf } from './visitor.js'

export { brokerAdmin, type AdminAccess, type BrokerAdminOptions } from './admin.js'
export { fmtTime, PAGE_SIZE, telemetryPages } from './pages.js'
export { d1Throttle, placeLabel, type RateLimitBinding, uaLabel, type Visitor, visitorOf } from './visitor.js'

export interface PublicSiteTelemetryOptions {
  /** The D1 database with `migrations/public-site/` applied. */
  db: D1Database
  /** The site's public origin (`https://hbt.hccs.dev`): links in Slack point here, and a cron has no request to ask. */
  origin: string
  /** Keys the daily visitor hash: a random secret (32+ bytes), never shown or logged. Unset: nothing is logged. */
  secret: string | undefined
  /** Where visits are posted. Unset, or an empty token or channel: kept in D1, not posted. */
  slack?: { token: string | undefined; channel: string | undefined; id?: string } | null
  /** Who may read (`brokerAdmin`, or your own). Unset: the admin pages and `/api/activity` refuse everyone. */
  admin?: AdminAccess | null
  /** Times in Slack and the admin pages. Default `America/New_York`. */
  timeZone?: string
  /** Days kept (default 30). */
  retainDays?: number
  /** One error's line in full in at most `perFingerprint` visits per `windowS` (default 10 per 24 h); per kind too. */
  caps?: { perFingerprint?: number; windowS?: number; kinds?: Readonly<Record<string, number>> }
  /** Slack sends per minute (default 10), and the waiting visits past which one notice replaces them (default 30). */
  ceiling?: { perMinute?: number; backlog?: number }
  /** Batches per client per minute (default 30, counted in D1), or a Workers rate-limiting binding. */
  throttle?: { perMinute?: number } | RateLimitBinding
  /** App events the site logs (`slog('movie.queued', …)`), as `sessionLogRoutes` takes them. */
  appEvents?: AppEvents
  /** Activity kinds beyond the defaults (see `DEFAULT_ACTIVITY_KINDS`). */
  kinds?: ActivityKinds
  paths?: { sessionLog?: string; activity?: string; admin?: string }
}

export interface PublicSiteTelemetry {
  /** The telemetry routes (and the admin access's own): a Response, or null for every other path. */
  fetch(req: Request, ctx?: SessionLogCtx): Promise<Response | null>
  /** The cron's work: post what's waiting, and age out what's past retention. */
  scheduled(): Promise<void>
  /** What's misconfigured (empty when nothing is). */
  problems: readonly string[]
}

/** Problems already logged by this isolate, so each is logged once, not per request. */
const logged = new Set<string>()

const DEFAULT_PATHS = { sessionLog: '/api/session-log', activity: '/api/activity', admin: '/admin/telemetry' }

export function publicSiteTelemetry(o: PublicSiteTelemetryOptions): PublicSiteTelemetry {
  const problems: string[] = []
  const paths = { ...DEFAULT_PATHS, ...o.paths }
  const timeZone = o.timeZone ?? 'America/New_York'
  const retainDays = o.retainDays ?? 30
  let origin: string | null = null
  try {
    const u = new URL(o.origin)
    if (u.origin !== o.origin || !['http:', 'https:'].includes(u.protocol)) throw new Error()
    origin = u.origin
  } catch {
    problems.push(`origin ${JSON.stringify(o.origin)} isn't an http(s) origin: Slack posts carry no links`)
  }
  const secret = o.secret ?? ''
  if (secret.length < 16) problems.push('the visitor secret is unset or shorter than 16 characters: nothing is logged')
  if (!o.admin) problems.push('no admin access: the admin pages and /api/activity refuse everyone')
  problems.push(...(o.admin?.problems ?? []))

  const link = (path: string): string | null => (origin ? `${origin}${path}` : null)
  const sinks: ActivitySink[] = []
  if (o.slack) {
    const { token, channel } = o.slack
    if (!token?.trim()) problems.push('the Slack token is empty: visits are kept, not posted')
    else if (!channel?.trim()) problems.push('the Slack channel is empty: visits are kept, not posted')
    else {
      sinks.push(slackActivitySink({
        id: o.slack.id ?? 'slack', staffOnly: true, token, channel, timeZone,
        eventHref: line => (line.path ? link(line.path) : null),
        sessionHref: sid => link(`${paths.admin}/sessions/${sid}`),
        burstHref: b => link(`${paths.admin}/bursts/${encodeURIComponent(b.id)}`),
      }))
    }
  }
  for (const p of problems) {
    if (!logged.has(p)) {
      logged.add(p)
      console.error(`telemetry: ${p}`)
    }
  }

  const store = d1ActivityStore(o.db, { caps: true })
  const feed = activityFeed({
    store,
    sinks,
    ...(o.kinds ? { kinds: o.kinds } : {}),
    caps: {
      perFingerprint: o.caps?.perFingerprint ?? CAP_PER_FINGERPRINT,
      windowS: o.caps?.windowS ?? CAP_WINDOW_S,
      ...(o.caps?.kinds ? { kinds: o.caps.kinds } : {}),
      href: fp => link(`${paths.admin}/errors/${fp}`),
    },
    ceiling: { perMinute: o.ceiling?.perMinute ?? 10, backlog: o.ceiling?.backlog ?? 30, ...(origin ? { href: `${origin}${paths.admin}` } : {}) },
  })

  /** One hash per request, shared by `identify`, the actor and the throttle. */
  const visitors = new WeakMap<Request, Promise<Visitor>>()
  const visitor = (req: Request): Promise<Visitor> => {
    let v = visitors.get(req)
    if (!v) {
      v = visitorOf(req, secret)
      visitors.set(req, v)
    }
    return v
  }

  const throttleOpt = o.throttle ?? {}
  const binding = 'limit' in throttleOpt ? throttleOpt : null
  const counter = binding ? null : d1Throttle(o.db, (throttleOpt as { perMinute?: number }).perMinute ?? 30)

  const requireAdmin = o.admin
    ? (req: Request) => o.admin!.requireAdmin(req)
    : async () => Response.json({ error: 'no admin access is configured' }, { status: 403, headers: { 'cache-control': 'no-store' } })

  const sessionStore = d1SessionLogStore(o.db)
  const hooks = sessionLogActivity(feed, {
    actor: async ({ who, req }) => who.via === 'sso' && who.email
      ? { id: `email:${who.email}`, name: who.email, via: 'sso' }
      : { id: (await visitor(req)).id, name: (await visitor(req)).name, via: 'public' },
    client: async ({ req }) => (await visitor(req)).id.slice('visitor:'.length),
    // The configured origin, not the request's (`http://` under `wrangler dev`, or a proxy's).
    ...(origin ? { origin } : {}),
  })
  const quiet = (what: string) => (e: unknown) => console.error(`telemetry: ${what}: ${(e as Error).message}`)
  const sessionLog = sessionLogRoutes({
    store: sessionStore,
    basePath: paths.sessionLog,
    onByDefault: true,
    retainDays,
    ...(o.appEvents ? { appEvents: o.appEvents } : {}),
    async identify(req): Promise<SessionLogWho | null> {
      if (secret.length < 16) return null
      const admin = await o.admin?.viewer?.(req)
      if (admin) return { email: admin, via: 'sso' }
      return { email: null, via: 'public', subjectName: (await visitor(req)).name }
    },
    requireAdmin,
    async throttle(req) {
      const key = (await visitor(req)).id
      return binding ? !(await binding.limit({ key })).success : counter!.over(key)
    },
    // Each stored batch: its events into the feed, then a drain (the ceiling keeps Slack's rate in check).
    async onStored(e) {
      await hooks.onStored(e)
      await feed.flush(10).catch(quiet('posting'))
    },
    onPurge: hooks.onPurge,
  })
  const activity = activityRoutes({ feed, store, requireAdmin, basePath: paths.activity })
  const pages = telemetryPages({ db: o.db, activity: store, sessions: sessionStore, admin: o.admin ?? null, base: paths.admin, timeZone, problems })

  const ours = (path: string): boolean =>
    [paths.sessionLog, paths.activity, paths.admin].some(p => path === p || path.startsWith(`${p}/`))

  return {
    problems,
    async fetch(req, ctx) {
      try {
        return (await o.admin?.fetch?.(req)) ?? (await sessionLog(req, ctx)) ?? (await activity(req)) ?? (await pages(req))
      } catch (e) {
        quiet(new URL(req.url).pathname)(e)
        // Never the site's own routes: only a telemetry path answers for a telemetry failure.
        return ours(new URL(req.url).pathname) ? Response.json({ error: 'telemetry failed' }, { status: 500 }) : null
      }
    },
    async scheduled() {
      await feed.flush(100).catch(quiet('posting'))
      const nowMs = Date.now()
      const cutoff = Math.floor(nowMs / 1000) - retainDays * 86_400
      try {
        await sessionStore.purge(cutoff)
        for (let i = 0; i < 10; i++) {
          const r = await feed.purge(cutoff)
          if (!r.events && !r.bursts && !r.posts) break
        }
        await counter?.purge(nowMs)
      } catch (e) {
        quiet('purging')(e)
      }
    },
  }
}
