/**
 * D1 (Cloudflare's SQLite) adapter — a file boundary, not an abstraction layer.
 * Row I/O plus the one piece of logic that must be SQL: the atomic redeem CAS.
 * Any other SQLite (Turso, better-sqlite3) or Postgres backend is a sibling
 * file of about this size; nothing here needs a plugin registry to swap.
 *
 * Apply `migrations/` first.
 */
import { previewBot } from '../core/bots.js'
import type { AccessEvent, AuditSink } from '../core/audit.js'
import type { PendingAuth } from '../core/email-codes.js'
import { AVATAR_SEED_PENDING, type AvatarSourceKind, type Profile } from '../core/profile.js'
import type { AccessRequest, RequestStatus } from '../core/requests.js'
import type { AllowEntry, AllowlistStore, AuditQuery, GrantStore, PendingAuthStore, ProfileStore, RequestStore } from '../core/store.js'
import { type Grant, type Subject, formatScopes, parseScopes } from '../core/types.js'

interface GrantRow {
  id: string
  name: string | null
  note: string | null
  subject_json: string | null
  email: string | null
  scopes: string
  max_redeems: number | null
  redeems: number
  expires_at: number | null
  session_ttl: number | null
  created_at: number
  created_by: string
  disabled_at: number | null
  revoked_at: number | null
  expiry_ends_sessions: number
  sessions_invalid_before: number | null
  first_used_at: number | null
  last_used_at: number | null
  service: number
  anon: number
  kept: number
}

const COLS =
  'id, name, note, subject_json, email, scopes, max_redeems, redeems, expires_at, session_ttl, created_at, created_by, disabled_at, revoked_at, expiry_ends_sessions, sessions_invalid_before, first_used_at, last_used_at, service, anon, token_enc IS NOT NULL AS kept'

function parseSubject(json: string | null): Subject | null {
  if (!json) return null
  try {
    return JSON.parse(json) as Subject
  } catch {
    // A malformed blob is cosmetic (it only feeds greeting/watermark copy);
    // failing the whole auth check over it would be the wrong trade.
    return null
  }
}

const toGrant = (r: GrantRow): Grant => ({
  id: r.id,
  name: r.name,
  note: r.note,
  subject: parseSubject(r.subject_json),
  email: r.email,
  scopes: parseScopes(r.scopes),
  maxRedeems: r.max_redeems,
  redeems: r.redeems,
  expiresAt: r.expires_at,
  sessionTtlS: r.session_ttl,
  createdAt: r.created_at,
  createdBy: r.created_by,
  disabledAt: r.disabled_at,
  revokedAt: r.revoked_at,
  expiryEndsSessions: r.expiry_ends_sessions !== 0,
  sessionsInvalidBefore: r.sessions_invalid_before,
  firstUsedAt: r.first_used_at,
  lastUsedAt: r.last_used_at,
  service: r.service !== 0,
  anon: r.anon !== 0,
  kept: r.kept !== 0,
})

export function d1GrantStore(db: D1Database): GrantStore {
  return {
    async byId(id) {
      const row = await db.prepare(`SELECT ${COLS} FROM grants WHERE id = ?`).bind(id).first<GrantRow>()
      return row ? toGrant(row) : null
    },

    async byTokenHash(tokenHash) {
      const row = await db.prepare(`SELECT ${COLS} FROM grants WHERE token_hash = ?`).bind(tokenHash).first<GrantRow>()
      return row ? toGrant(row) : null
    },

    async insert(g, tokenHash) {
      await db
        .prepare(
          `INSERT INTO grants (id, token_hash, name, note, subject_json, email, scopes, max_redeems, redeems,
                               expires_at, session_ttl, created_at, created_by, expiry_ends_sessions, service, anon)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          g.id,
          tokenHash,
          g.name,
          g.note,
          g.subject ? JSON.stringify(g.subject) : null,
          g.email,
          formatScopes(g.scopes),
          g.maxRedeems,
          g.expiresAt,
          g.sessionTtlS,
          g.createdAt,
          g.createdBy,
          g.expiryEndsSessions ? 1 : 0,
          g.service ? 1 : 0,
          g.anon ? 1 : 0,
        )
        .run()
    },

    async redeem(id, nowS) {
      // Single-statement CAS: the cap, expiry and revocation guards are in the
      // WHERE clause, so two simultaneous opens of a max_redeems:1 link can't
      // both pass. RETURNING gives us the post-increment row for free.
      const row = await db
        .prepare(
          `UPDATE grants
              SET redeems = redeems + 1,
                  first_used_at = COALESCE(first_used_at, ?),
                  last_used_at = ?
            WHERE id = ?
              AND revoked_at IS NULL
              AND disabled_at IS NULL
              AND (expires_at IS NULL OR expires_at > ?)
              AND (max_redeems IS NULL OR redeems < max_redeems)
            RETURNING ${COLS}`,
        )
        .bind(nowS, nowS, id, nowS)
        .first<GrantRow>()
      return row ? toGrant(row) : null
    },

    async touch(id, nowS, minIntervalS) {
      await db
        .prepare(`UPDATE grants SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)`)
        .bind(nowS, id, nowS - minIntervalS)
        .run()
    },

    async revoke(id, nowS) {
      const res = await db.prepare(`UPDATE grants SET revoked_at = ?, token_enc = NULL WHERE id = ? AND revoked_at IS NULL`).bind(nowS, id).run()
      return (res.meta?.changes ?? 0) > 0
    },

    async setDisabled(id, nowS) {
      // Guarded on `revoked_at IS NULL`: revocation is final, so a disabled
      // link can be re-enabled but a revoked one can never be resurrected.
      const res = await db
        .prepare(`UPDATE grants SET disabled_at = ? WHERE id = ? AND revoked_at IS NULL`)
        .bind(nowS, id)
        .run()
      return (res.meta?.changes ?? 0) > 0
    },

    async rotate(id, newTokenHash, sessionsInvalidBefore) {
      // Single-statement swap of `token_hash`, guarded on the grant existing and
      // not revoked (revocation is terminal). `COALESCE` means a plain re-key
      // (null) leaves any prior rotation epoch in place rather than clearing it.
      const row = await db
        .prepare(
          `UPDATE grants
              SET token_hash = ?,
                  token_enc = NULL,
                  sessions_invalid_before = COALESCE(?, sessions_invalid_before)
            WHERE id = ? AND revoked_at IS NULL
            RETURNING ${COLS}`,
        )
        .bind(newTokenHash, sessionsInvalidBefore, id)
        .first<GrantRow>()
      return row ? toGrant(row) : null
    },

    async keptToken(id) {
      const row = await db
        .prepare('SELECT token_enc, token_hash FROM grants WHERE id = ? AND token_enc IS NOT NULL')
        .bind(id)
        .first<{ token_enc: string; token_hash: string }>()
      return row ? { tokenEnc: row.token_enc, tokenHash: row.token_hash } : null
    },

    async keepToken(id, tokenHash, tokenEnc) {
      const res = await db
        .prepare('UPDATE grants SET token_enc = ? WHERE id = ? AND token_hash = ? AND revoked_at IS NULL')
        .bind(tokenEnc, id, tokenHash)
        .run()
      return (res.meta?.changes ?? 0) > 0
    },

    async update(id, patch) {
      const cols: Record<string, unknown> = {}
      if ('name' in patch) cols.name = patch.name ?? null
      if ('note' in patch) cols.note = patch.note ?? null
      if ('expiresAt' in patch) cols.expires_at = patch.expiresAt ?? null
      if ('maxRedeems' in patch) cols.max_redeems = patch.maxRedeems ?? null
      if ('sessionTtlS' in patch) cols.session_ttl = patch.sessionTtlS ?? null
      if ('expiryEndsSessions' in patch) cols.expiry_ends_sessions = patch.expiryEndsSessions ? 1 : 0
      if ('service' in patch) cols.service = patch.service ? 1 : 0
      if ('anon' in patch) cols.anon = patch.anon ? 1 : 0
      if ('email' in patch) cols.email = patch.email ?? null
      if (patch.scopes) cols.scopes = formatScopes(patch.scopes)
      if ('subject' in patch) cols.subject_json = patch.subject ? JSON.stringify(patch.subject) : null
      const entries = Object.entries(cols)
      // An empty patch is a read, not a no-op write: callers get the row back
      // either way, so `update(id, {})` doesn't have to be special-cased.
      if (!entries.length) return await this.byId(id)
      const row = await db
        .prepare(`UPDATE grants SET ${entries.map(([c]) => `${c} = ?`).join(', ')} WHERE id = ? RETURNING ${COLS}`)
        .bind(...entries.map(([, v]) => v), id)
        .first<GrantRow>()
      return row ? toGrant(row) : null
    },

    async list(opts) {
      const where: string[] = []
      const binds: unknown[] = []
      if (!opts?.includeRevoked) where.push('revoked_at IS NULL')
      if (opts?.includeDisabled === false) where.push('disabled_at IS NULL')
      if (opts?.createdBy !== undefined) {
        where.push('created_by = ?')
        binds.push(opts.createdBy)
      }
      const { results } = await db
        .prepare(`SELECT ${COLS} FROM grants ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC`)
        .bind(...binds)
        .all<GrantRow>()
      return results.map(toGrant)
    },
  }
}

interface RequestRow {
  id: string
  email: string
  name: string | null
  subject_json: string | null
  note: string | null
  created_at: number
  status: RequestStatus
  decided_at: number | null
  decided_by: string | null
  grant_id: string | null
}

const REQ_COLS = 'id, email, name, subject_json, note, created_at, status, decided_at, decided_by, grant_id'

const toRequest = (r: RequestRow): AccessRequest => ({
  id: r.id,
  email: r.email,
  name: r.name,
  subject: parseSubject(r.subject_json),
  note: r.note,
  createdAt: r.created_at,
  status: r.status,
  decidedAt: r.decided_at,
  decidedBy: r.decided_by,
  grantId: r.grant_id,
})

export function d1RequestStore(db: D1Database): RequestStore {
  return {
    async byId(id) {
      const row = await db.prepare(`SELECT ${REQ_COLS} FROM access_requests WHERE id = ?`).bind(id).first<RequestRow>()
      return row ? toRequest(row) : null
    },

    async pendingByEmail(email) {
      const row = await db
        .prepare(`SELECT ${REQ_COLS} FROM access_requests WHERE email = ? AND status = 'pending'`)
        .bind(email)
        .first<RequestRow>()
      return row ? toRequest(row) : null
    },

    async insert(r, ipHash) {
      await db
        .prepare(
          `INSERT INTO access_requests (id, email, name, subject_json, note, created_at, status, decided_at, decided_by, grant_id, ip_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          r.id,
          r.email,
          r.name,
          r.subject ? JSON.stringify(r.subject) : null,
          r.note,
          r.createdAt,
          r.status,
          r.decidedAt,
          r.decidedBy,
          r.grantId,
          ipHash,
        )
        .run()
    },

    async decide(id, { status, decidedBy, grantId, nowS }) {
      // Guarded on `status = 'pending'`, so two admins clicking approve at once
      // produce one decision rather than two grants and a lost update.
      const row = await db
        .prepare(
          `UPDATE access_requests SET status = ?, decided_at = ?, decided_by = ?, grant_id = ?
            WHERE id = ? AND status = 'pending'
            RETURNING ${REQ_COLS}`,
        )
        .bind(status, nowS, decidedBy, grantId, id)
        .first<RequestRow>()
      return row ? toRequest(row) : null
    },

    async reverse(id, { from, status, decidedBy, grantId, nowS }) {
      const row = await db
        .prepare(
          `UPDATE access_requests SET status = ?, decided_at = ?, decided_by = ?, grant_id = ?
            WHERE id = ? AND status = ?
            RETURNING ${REQ_COLS}`,
        )
        .bind(status, nowS, decidedBy, grantId, id, from)
        .first<RequestRow>()
      return row ? toRequest(row) : null
    },

    async list(opts) {
      const where = opts?.status ? 'WHERE status = ?' : ''
      const binds = opts?.status ? [opts.status] : []
      const { results } = await db
        .prepare(`SELECT ${REQ_COLS} FROM access_requests ${where} ORDER BY created_at DESC LIMIT ?`)
        .bind(...binds, opts?.limit ?? 200)
        .all<RequestRow>()
      return results.map(toRequest)
    },

    async countSince(sinceS, by) {
      const col = by.email !== undefined ? 'email' : 'ip_hash'
      const value = by.email ?? by.ipHash
      if (value == null) return 0
      const row = await db
        .prepare(`SELECT COUNT(*) AS n FROM access_requests WHERE ${col} = ? AND created_at >= ?`)
        .bind(value, sinceS)
        .first<{ n: number }>()
      return row?.n ?? 0
    },
  }
}

export interface RollupResult {
  /** Raw rows collapsed and removed. */
  rolledUp: number
  /** Daily buckets written or incremented. */
  buckets: number
  /** Rows at or after this timestamp were left alone. */
  cutoff: number
}

/**
 * Collapse raw `access_log` rows older than `olderThanDays` into daily buckets,
 * then delete them. Idempotent: re-running produces the same table, because the
 * upsert adds to existing buckets and the source rows are gone.
 *
 * Schedule it from a Worker cron (Pages Functions have no scheduler of their
 * own) or call it from an admin route. Retention is the other thing a hosted
 * analytics tool does for you; a first-party log has to do it deliberately.
 */
export async function rollupAccessLog(
  db: D1Database,
  { olderThanDays = 90, nowS = Math.floor(Date.now() / 1000) }: { olderThanDays?: number; nowS?: number } = {},
): Promise<RollupResult> {
  const cutoff = nowS - olderThanDays * 86400
  const before = await db
    .prepare(`SELECT COUNT(*) AS n FROM access_log WHERE ts < ?`)
    .bind(cutoff)
    .first<{ n: number }>()
  if (!before?.n) return { rolledUp: 0, buckets: 0, cutoff }

  // COALESCE the grouping keys: SQLite treats NULLs as distinct in a PRIMARY
  // KEY, so without it every NULL-path row would get its own bucket and the
  // upsert would never merge.
  const upsert = await db
    .prepare(
      `INSERT INTO access_log_daily (day, event, grant_id, path, country, events, clients)
       SELECT ts / 86400,
              event,
              COALESCE(grant_id, ''),
              COALESCE(path, ''),
              COALESCE(country, ''),
              COUNT(*),
              COUNT(DISTINCT ip_hash)
         FROM access_log
        WHERE ts < ?
        GROUP BY ts / 86400, event, COALESCE(grant_id, ''), COALESCE(path, ''), COALESCE(country, '')
       ON CONFLICT (day, event, grant_id, path, country) DO UPDATE SET
              events = events + excluded.events,
              clients = MAX(clients, excluded.clients)`,
    )
    .bind(cutoff)
    .run()

  await db.prepare(`DELETE FROM access_log WHERE ts < ?`).bind(cutoff).run()
  return { rolledUp: before.n, buckets: upsert.meta?.changes ?? 0, cutoff }
}

/**
 * Read side of the access log. This is what turns rows into the sentence the
 * admin view exists to say: "Bob's link: redeemed 4 times from 2 countries,
 * last seen 2h ago, 37 views, mostly /finances/2025."
 */
export function d1AuditQuery(db: D1Database): AuditQuery {
  return {
    async activity(grantId) {
      // Grouped, so the row count is bounded by distinct clients, not by events. A preview bot's rows (or an older
      // `redeem` by one) count as previews, and stay out of the clients, countries and dates that say who opened it.
      const groups = await db
        .prepare(
          `SELECT event, ip_hash, ua, country, CASE WHEN event = 'preview' THEN reason END AS bot,
                  CASE WHEN event = 'staff-click' THEN session_sub END AS staff,
                  COUNT(*) AS n, MIN(ts) AS first_seen, MAX(ts) AS last_seen
             FROM access_log WHERE grant_id = ? GROUP BY 1, 2, 3, 4, 5, 6`,
        )
        .bind(grantId)
        .all<{ event: string; ip_hash: string | null; ua: string | null; country: string | null; bot: string | null; staff: string | null; n: number; first_seen: number; last_seen: number }>()
      const ips = new Set<string>()
      const countrySet = new Set<string>()
      const bots = new Map<string, number>()
      const staff = new Map<string, number>()
      let views = 0
      let botRedeems = 0
      let firstSeen: number | null = null
      let lastSeen: number | null = null
      for (const g of groups.results) {
        if (g.event === 'staff-click') {
          const who = g.staff?.startsWith('e:') ? g.staff.slice(2) : 'staff'
          staff.set(who, (staff.get(who) ?? 0) + g.n)
          continue
        }
        const bot = g.event === 'preview' ? (g.bot ?? 'bot') : g.event === 'redeem' ? previewBot(g.ua) : null
        if (bot !== null) {
          bots.set(bot, (bots.get(bot) ?? 0) + g.n)
          if (g.event === 'redeem') botRedeems += g.n
          continue
        }
        if (g.ip_hash !== null) ips.add(g.ip_hash)
        if (g.country !== null) countrySet.add(g.country)
        if (g.event === 'view') views += g.n
        firstSeen = firstSeen === null ? g.first_seen : Math.min(firstSeen, g.first_seen)
        lastSeen = lastSeen === null ? g.last_seen : Math.max(lastSeen, g.last_seen)
      }
      const paths = await db
        .prepare(
          `SELECT path, COUNT(*) AS views FROM access_log
            WHERE grant_id = ? AND event = 'view' AND path IS NOT NULL
            GROUP BY path ORDER BY views DESC, path LIMIT 5`,
        )
        .bind(grantId)
        .all<{ path: string; views: number }>()
      return {
        grantId,
        distinctIps: ips.size,
        countries: [...countrySet].sort(),
        views,
        firstSeen,
        lastSeen,
        topPaths: paths.results,
        previews: [...bots.values()].reduce((a, b) => a + b, 0),
        previewBots: [...bots].sort(([x, a], [y, b]) => b - a || (x < y ? -1 : 1)).map(([name]) => name),
        botRedeems,
        staffClicks: [...staff].sort(([x, a], [y, b]) => b - a || (x < y ? -1 : 1)).map(([who]) => who),
      }
    },

    async recent(opts) {
      const where: string[] = []
      const binds: unknown[] = []
      if (opts?.grantId) {
        where.push('l.grant_id = ?')
        binds.push(opts.grantId)
      }
      // Scope an admin to their own links (the demo's per-visitor sandbox).
      const join = opts?.createdBy === undefined ? '' : 'JOIN grants g ON g.id = l.grant_id'
      if (opts?.createdBy !== undefined) {
        where.push('g.created_by = ?')
        binds.push(opts.createdBy)
      }
      const { results } = await db
        .prepare(
          `SELECT l.id, l.ts, l.event, l.grant_id, l.session_sub, l.path, l.reason, l.country,
                  l.city, l.region, l.as_org, l.ua, l.ip_hash, l.referer
             FROM access_log l ${join}
             ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
            ORDER BY l.id DESC LIMIT ?`,
        )
        .bind(...binds, opts?.limit ?? 100)
        .all<{
          id: number
          ts: number
          event: string
          grant_id: string | null
          session_sub: string | null
          path: string | null
          reason: string | null
          country: string | null
          city: string | null
          region: string | null
          as_org: string | null
          ua: string | null
          ip_hash: string | null
          referer: string | null
        }>()
      return results.map(r => ({
        id: r.id,
        ts: r.ts,
        event: r.event,
        grantId: r.grant_id,
        sessionSub: r.session_sub,
        path: r.path,
        reason: r.reason,
        country: r.country,
        city: r.city,
        region: r.region,
        asOrg: r.as_org,
        ua: r.ua,
        ipHash: r.ip_hash,
        referer: r.referer,
      }))
    },
  }
}

/**
 * Access-log sink. `view` rows carry an hour bucket and hit a partial unique
 * index, so the per-(session, browser, path, hour) dedupe is enforced by the DB rather
 * than by a read-then-write race in the worker.
 */
export function d1AuditSink(db: D1Database): AuditSink {
  return {
    async log(e: AccessEvent) {
      // Dedupe per (event, session, browser, path, hour) for chatty-but-uninformative
      // repeats: `view` rows, and `deny` rows from a session we can already
      // name — a revoked link's browser re-denies on every page load, and the
      // second row through the tenth tell you nothing the first didn't.
      //
      // A deny with no `session_sub` came from a *presented token*, not a known
      // session. Those always land: repeated bad tokens are someone probing,
      // which is exactly the signal the log exists to keep.
      const dedupe = e.event === 'view' || (e.event === 'deny' && !!e.sessionSub)
      const bucket = dedupe ? Math.floor(e.ts / 3600) : null
      await db
        .prepare(
          `INSERT INTO access_log (ts, event, grant_id, session_sub, sid, path, status, ip_hash, ua, country, city, region, as_org, referer, reason, bucket)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT DO NOTHING`,
        )
        .bind(
          e.ts,
          e.event,
          e.grantId ?? null,
          e.sessionSub ?? null,
          e.sid ?? '',
          e.path ?? null,
          e.status ?? null,
          e.ipHash ?? null,
          e.ua ?? null,
          e.country ?? null,
          e.city ?? null,
          e.region ?? null,
          e.asOrg ?? null,
          e.referer ?? null,
          e.reason ?? null,
          bucket,
        )
        .run()
    },
  }
}

interface ProfileRow {
  email: string
  name: string | null
  avatar: string | null
  avatar_src: string | null
  updated_at: number
  slack_emoji?: string | null
}

const toProfile = (r: ProfileRow): Profile => ({
  email: r.email,
  name: r.name,
  avatar: r.avatar,
  avatarSrc: (r.avatar_src as AvatarSourceKind | null) ?? null,
  updatedAt: r.updated_at,
  slackEmoji: r.slack_emoji ?? null,
})

/** The `profiles` table (`migrations/`). */
export function d1ProfileStore(db: D1Database): ProfileStore {
  return {
    async get(email) {
      const row = await db
        // `*`, not a column list: `slack_emoji` (migration 0007) reads as absent on a database without it.
        .prepare(`SELECT * FROM profiles WHERE email = ?`)
        .bind(email)
        .first<ProfileRow>()
      return row ? toProfile(row) : null
    },

    async put(profile) {
      // Upsert: a profile is a property of the person, edited in place, not an
      // append-only log.
      await db
        .prepare(
          `INSERT INTO profiles (email, name, avatar, avatar_src, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(email) DO UPDATE SET
             name = excluded.name,
             avatar = excluded.avatar,
             avatar_src = excluded.avatar_src,
             updated_at = excluded.updated_at`,
        )
        .bind(profile.email, profile.name, profile.avatar, profile.avatarSrc, profile.updatedAt)
        .run()
    },

    async del(email) {
      await db.prepare(`DELETE FROM profiles WHERE email = ?`).bind(email).run()
    },

    async setSlackEmoji(email, emoji) {
      await db
        .prepare(
          `INSERT INTO profiles (email, name, avatar, avatar_src, updated_at, slack_emoji)
           VALUES (?, NULL, NULL, '${AVATAR_SEED_PENDING}', 0, ?)
           ON CONFLICT(email) DO UPDATE SET slack_emoji = excluded.slack_emoji`,
        )
        .bind(email, emoji)
        .run()
    },
  }
}

interface PendingAuthRow {
  id: string
  email: string
  token_hash: string
  code_hash: string
  created_at: number
  expires_at: number
  consumed_at: number | null
  attempts: number
  ip_hash: string | null
  /** From `migrations/0009_pending_auth_binder.sql` and `0010_pending_auth_revoked.sql`: absent from a database without them. */
  binder_hash?: string | null
  revoked_at?: number | null
  /** These three come with `migrations/0012_pending_auth_ref.sql`: absent from a database without it. */
  ref?: string | null
  next?: string | null
  ref_spent_at?: number | null
}

const toPendingAuth = (r: PendingAuthRow): PendingAuth => ({
  id: r.id,
  email: r.email,
  tokenHash: r.token_hash,
  codeHash: r.code_hash,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  consumedAt: r.consumed_at,
  attempts: r.attempts,
  ipHash: r.ip_hash,
  binderHash: r.binder_hash ?? null,
  revokedAt: r.revoked_at ?? null,
  ref: r.ref ?? null,
  next: r.next ?? null,
  refSpentAt: r.ref_spent_at ?? null,
})

// `revoked_at` isn't written: it starts null, so a database without 0010 takes sign-ins (revoking one needs it).
const PENDING_COLS = `id, email, token_hash, code_hash, created_at, expires_at, consumed_at, attempts, ip_hash`

/** Databases whose `pending_auth` has `binder_hash` (0009). Only a yes is kept: a column, once added, stays. */
const binderTables = new WeakMap<D1Database, true>()

/**
 * Whether `pending_auth` has `binder_hash`. Without 0009 a sign-in keeps no binder, so its link signs in only from the
 * page it shows (one more tap), in every browser; once 0009 is applied, the next sign-in keeps one.
 */
async function hasBinder(db: D1Database): Promise<boolean> {
  if (binderTables.has(db)) return true
  const { results } = await db.prepare(`PRAGMA table_info(pending_auth)`).all<{ name: string }>()
  const has = results.some(c => c.name === 'binder_hash')
  if (has) binderTables.set(db, true)
  return has
}

export function d1PendingAuthStore(db: D1Database): PendingAuthStore {
  const byId = async (id: string): Promise<PendingAuth | null> => {
    const row = await db
      .prepare(`SELECT * FROM pending_auth WHERE id = ?`)
      .bind(id)
      .first<PendingAuthRow>()
    return row ? toPendingAuth(row) : null
  }
  return {
    byId,

    async byTokenHash(tokenHash) {
      const row = await db
        .prepare(`SELECT * FROM pending_auth WHERE token_hash = ?`)
        .bind(tokenHash)
        .first<PendingAuthRow>()
      return row ? toPendingAuth(row) : null
    },

    async insert(row) {
      // `ref` and `next` only when the sign-in has them, so a database without 0012 still takes every other sign-in.
      const staged = row.ref != null || row.next != null
      // A staged sign-in always writes its binder: a ref goes only to the browser that asked, so it can't do without.
      const binder = row.binderHash != null && (staged || (await hasBinder(db)))
      const cols = [PENDING_COLS, ...(binder ? ['binder_hash'] : []), ...(staged ? ['ref', 'next'] : [])].join(', ')
      const values = [
        row.id,
        row.email,
        row.tokenHash,
        row.codeHash,
        row.createdAt,
        row.expiresAt,
        row.consumedAt,
        row.attempts,
        row.ipHash,
        ...(binder ? [row.binderHash] : []),
        ...(staged ? [row.ref ?? null, row.next ?? null] : []),
      ]
      await db
        .prepare(`INSERT INTO pending_auth (${cols}) VALUES (${values.map(() => '?').join(', ')})`)
        .bind(...values)
        .run()
    },

    async consume(id, nowS) {
      // Single-statement CAS: only the first caller flips `consumed_at`, so a
      // clicked link and a typed code can never both mint a session.
      const res = await db
        .prepare(`UPDATE pending_auth SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL`)
        .bind(nowS, id)
        .run()
      return res.meta.changes === 1 ? byId(id) : null
    },

    async revoke(id, nowS) {
      const res = await db
        .prepare(`UPDATE pending_auth SET revoked_at = ?, consumed_at = COALESCE(consumed_at, ?) WHERE id = ? AND revoked_at IS NULL`)
        .bind(nowS, nowS, id)
        .run()
      return res.meta.changes === 1 ? byId(id) : null
    },

    async spendRef(id, nowS) {
      // Guarded like `consume`: only the first caller stamps it, so a reload or a retry can't redo the app's action.
      const res = await db
        .prepare(`UPDATE pending_auth SET ref_spent_at = ? WHERE id = ? AND ref IS NOT NULL AND ref_spent_at IS NULL AND revoked_at IS NULL`)
        .bind(nowS, id)
        .run()
      return res.meta.changes === 1 ? ((await byId(id))?.ref ?? null) : null
    },

    async bumpAttempts(id) {
      await db.prepare(`UPDATE pending_auth SET attempts = attempts + 1 WHERE id = ?`).bind(id).run()
      const row = await db.prepare(`SELECT attempts FROM pending_auth WHERE id = ?`).bind(id).first<{ attempts: number }>()
      return row?.attempts ?? 0
    },

    async countSince(email, sinceS) {
      const row = await db
        .prepare(`SELECT COUNT(*) AS n FROM pending_auth WHERE email = ? AND created_at >= ?`)
        .bind(email, sinceS)
        .first<{ n: number }>()
      return row?.n ?? 0
    },

    async countSinceByIp(ipHash, sinceS) {
      const row = await db
        .prepare(`SELECT COUNT(*) AS n FROM pending_auth WHERE ip_hash = ? AND created_at >= ?`)
        .bind(ipHash, sinceS)
        .first<{ n: number }>()
      return row?.n ?? 0
    },
  }
}

interface AllowRow {
  email: string
  scopes: string
  source: string
  note: string | null
  added_by: string | null
  updated_at: number
}

const toAllowEntry = (r: AllowRow): AllowEntry => ({
  email: r.email,
  scopes: parseScopes(r.scopes),
  source: r.source,
  note: r.note,
  addedBy: r.added_by,
  updatedAt: r.updated_at,
})

const ALLOW_COLS = 'email, scopes, source, note, added_by, updated_at'

export function d1Allowlist(db: D1Database): AllowlistStore {
  const upsert = (e: AllowEntry) =>
    db
      .prepare(
        `INSERT INTO allowed_emails (email, scopes, source, note, added_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(email) DO UPDATE SET
           scopes = excluded.scopes,
           source = excluded.source,
           note = excluded.note,
           added_by = excluded.added_by,
           updated_at = excluded.updated_at`,
      )
      .bind(e.email.toLowerCase(), formatScopes(e.scopes), e.source, e.note, e.addedBy, e.updatedAt)

  return {
    async lookup(email) {
      const row = await db
        .prepare(`SELECT scopes FROM allowed_emails WHERE email = ?`)
        .bind(email.toLowerCase())
        .first<{ scopes: string }>()
      return row ? parseScopes(row.scopes) : null
    },

    async list() {
      const { results } = await db.prepare(`SELECT ${ALLOW_COLS} FROM allowed_emails ORDER BY email`).all<AllowRow>()
      return results.map(toAllowEntry)
    },

    async put(entry) {
      await upsert(entry).run()
    },

    async remove(email) {
      const res = await db.prepare(`DELETE FROM allowed_emails WHERE email = ?`).bind(email.toLowerCase()).run()
      return (res.meta?.changes ?? 0) > 0
    },

    async replaceSource(source, entries) {
      // A sync owns exactly one source; refuse to write a row tagged otherwise,
      // so a bug can't let a `board@` pull overwrite a hand-added guest.
      for (const e of entries) {
        if (e.source !== source) {
          throw new Error(`replaceSource(${source}): entry ${e.email} carries source ${e.source}`)
        }
      }
      // One transaction: the delete and the re-insert land together, so a
      // sign-in mid-sync never sees the group momentarily empty.
      await db.batch([db.prepare(`DELETE FROM allowed_emails WHERE source = ?`).bind(source), ...entries.map(upsert)])
    },
  }
}

// Retained logins (a gate's opt-in `retained` mode) live in their own file;
// re-exported here so `/d1` stays the one D1 import.
export { d1RetainedStore } from './d1-retained.js'
