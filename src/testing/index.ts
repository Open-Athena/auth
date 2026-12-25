/**
 * In-memory stores for tests — this package's own, and any consumer's.
 *
 * Shipped rather than kept in `test/` because every adopter hits the same wall:
 * testing a gated route needs a `GrantStore`, and standing up D1 (or any SQL) to
 * assert "a revoked link 401s" is a lot of ceremony for a unit test. These
 * implement the same contracts the D1 adapter does, including the redemption cap
 * guard, so behaviour matches what production will do.
 *
 * Not for production: no persistence, no concurrency safety.
 */
import type { AccessEvent, AuditSink } from '../core/audit.js'
import type { AssetStore, StoredAsset } from '../core/assets.js'
import type { PendingAuth } from '../core/email-codes.js'
import { AVATAR_SEED_PENDING, type Profile } from '../core/profile.js'
import type { AccessRequest, RequestStatus } from '../core/requests.js'
import type { GrantListOpts, GrantStore, PendingAuthStore, ProfileStore, RequestListOpts, RequestStore } from '../core/store.js'
import { generateId } from '../core/tokens.js'
import type { Grant } from '../core/types.js'

export interface MemoryGrantStore extends GrantStore {
  /** Live rows, for assertions the interface doesn't expose. */
  rows: Map<string, Grant>
  /** tokenHash -> grant id. */
  hashes: Map<string, string>
  /** grant id -> sealed kept key. */
  sealed: Map<string, string>
}

export function memoryGrantStore(): MemoryGrantStore {
  const rows = new Map<string, Grant>()
  const hashes = new Map<string, string>()
  const sealed = new Map<string, string>()
  const hashOf = (id: string) => [...hashes].find(([, gid]) => gid === id)?.[0] ?? null
  const withKept = (g: Grant): Grant => ({ ...g, kept: sealed.has(g.id) })

  return {
    rows,
    hashes,
    sealed,
    async byId(id) {
      return rows.get(id) ?? null
    },
    async byTokenHash(tokenHash) {
      const id = hashes.get(tokenHash)
      return id ? (rows.get(id) ?? null) : null
    },
    async insert(grant, tokenHash) {
      rows.set(grant.id, { ...grant })
      hashes.set(tokenHash, grant.id)
    },
    async redeem(id, nowS) {
      // Mirrors the D1 adapter's single-statement CAS, guards and all.
      const g = rows.get(id)
      if (!g) return null
      if (g.revokedAt !== null) return null
      if (g.disabledAt !== null) return null
      if (g.expiresAt !== null && g.expiresAt <= nowS) return null
      if (g.maxRedeems !== null && g.redeems >= g.maxRedeems) return null
      const next: Grant = { ...g, redeems: g.redeems + 1, firstUsedAt: g.firstUsedAt ?? nowS, lastUsedAt: nowS }
      rows.set(id, next)
      return next
    },
    async touch(id, nowS, minIntervalS) {
      const g = rows.get(id)
      if (!g) return
      if (g.lastUsedAt !== null && g.lastUsedAt >= nowS - minIntervalS) return
      rows.set(id, { ...g, lastUsedAt: nowS })
    },
    async revoke(id, nowS) {
      const g = rows.get(id)
      if (!g || g.revokedAt !== null) return false
      sealed.delete(id)
      rows.set(id, { ...g, revokedAt: nowS, kept: false })
      return true
    },
    async setDisabled(id, nowS) {
      const g = rows.get(id)
      // Revocation is final: a revoked link can never be re-enabled.
      if (!g || g.revokedAt !== null) return false
      rows.set(id, { ...g, disabledAt: nowS })
      return true
    },
    async rotate(id, newTokenHash, sessionsInvalidBefore) {
      const g = rows.get(id)
      if (!g || g.revokedAt !== null) return null
      // Drop the old token->id mapping so the old raw link stops resolving,
      // then point the new hash at the same row.
      for (const [h, gid] of hashes) if (gid === id) hashes.delete(h)
      hashes.set(newTokenHash, id)
      // COALESCE semantics: a plain re-key (null) keeps any prior epoch.
      sealed.delete(id)
      const next: Grant = { ...g, sessionsInvalidBefore: sessionsInvalidBefore ?? g.sessionsInvalidBefore, kept: false }
      rows.set(id, next)
      return next
    },
    async keptToken(id) {
      const tokenEnc = sealed.get(id)
      const tokenHash = hashOf(id)
      return tokenEnc && tokenHash ? { tokenEnc, tokenHash } : null
    },
    async keepToken(id, tokenHash, tokenEnc) {
      const g = rows.get(id)
      if (!g || g.revokedAt !== null || hashOf(id) !== tokenHash) return false
      if (tokenEnc === null) sealed.delete(id)
      else sealed.set(id, tokenEnc)
      rows.set(id, withKept(g))
      return true
    },
    async update(id, patch) {
      const g = rows.get(id)
      if (!g) return null
      const next: Grant = { ...g }
      if ('name' in patch) next.name = patch.name ?? null
      if ('note' in patch) next.note = patch.note ?? null
      if ('expiresAt' in patch) next.expiresAt = patch.expiresAt ?? null
      if ('maxRedeems' in patch) next.maxRedeems = patch.maxRedeems ?? null
      if ('sessionTtlS' in patch) next.sessionTtlS = patch.sessionTtlS ?? null
      if ('expiryEndsSessions' in patch) next.expiryEndsSessions = patch.expiryEndsSessions ?? true
      if ('service' in patch) next.service = !!patch.service
      if ('anon' in patch) next.anon = !!patch.anon
      if ('email' in patch) next.email = patch.email ?? null
      if ('subject' in patch) next.subject = patch.subject ?? null
      rows.set(id, next)
      return next
    },
    async list(opts?: GrantListOpts) {
      return [...rows.values()]
        .filter(
          g =>
            (opts?.includeRevoked || g.revokedAt === null) &&
            (opts?.includeDisabled !== false || g.disabledAt === null) &&
            (opts?.createdBy === undefined || g.createdBy === opts.createdBy),
        )
        .sort((a, b) => b.createdAt - a.createdAt)
    },
  }
}

export interface MemoryRequestStore extends RequestStore {
  rows: Map<string, AccessRequest>
}

export function memoryRequestStore(): MemoryRequestStore {
  const rows = new Map<string, AccessRequest>()
  const ips = new Map<string, string | null>()

  return {
    rows,
    async byId(id) {
      return rows.get(id) ?? null
    },
    async pendingByEmail(email) {
      return [...rows.values()].find(r => r.email === email && r.status === 'pending') ?? null
    },
    async insert(request, ipHash) {
      rows.set(request.id, { ...request })
      ips.set(request.id, ipHash)
    },
    async decide(id, { status, decidedBy, grantId, nowS }) {
      const r = rows.get(id)
      if (!r || r.status !== 'pending') return null
      const next: AccessRequest = { ...r, status: status as RequestStatus, decidedAt: nowS, decidedBy, grantId }
      rows.set(id, next)
      return next
    },
    async reverse(id, { from, status, decidedBy, grantId, nowS }) {
      const r = rows.get(id)
      if (!r || r.status !== from) return null
      const next: AccessRequest = { ...r, status: status as RequestStatus, decidedAt: nowS, decidedBy, grantId }
      rows.set(id, next)
      return next
    },
    async list(opts?: RequestListOpts) {
      return [...rows.values()]
        .filter(r => !opts?.status || r.status === opts.status)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, opts?.limit ?? 200)
    },
    async countSince(sinceS, by) {
      return [...rows.values()].filter(
        r =>
          r.createdAt >= sinceS &&
          (by.email !== undefined ? r.email === by.email : by.ipHash != null && ips.get(r.id) === by.ipHash),
      ).length
    },
  }
}

export interface MemoryProfileStore extends ProfileStore {
  rows: Map<string, Profile>
}

export function memoryProfileStore(): MemoryProfileStore {
  const rows = new Map<string, Profile>()
  return {
    rows,
    async get(email) {
      return rows.get(email) ?? null
    },
    async put({ slackEmoji: _ignored, ...profile }) {
      // `put` never writes the emoji: one set through `setSlackEmoji` stays.
      const kept = rows.get(profile.email)?.slackEmoji
      rows.set(profile.email, kept === undefined ? profile : { ...profile, slackEmoji: kept })
    },
    async del(email) {
      rows.delete(email)
    },
    async setSlackEmoji(email, emoji) {
      const row = rows.get(email)
      rows.set(email, row ? { ...row, slackEmoji: emoji } : { email, name: null, avatar: null, avatarSrc: AVATAR_SEED_PENDING, updatedAt: 0, slackEmoji: emoji })
    },
  }
}

export interface MemoryPendingAuthStore extends PendingAuthStore {
  rows: Map<string, PendingAuth>
}

export function memoryPendingAuthStore(): MemoryPendingAuthStore {
  const rows = new Map<string, PendingAuth>()
  return {
    rows,
    async insert(row) {
      rows.set(row.id, { ...row })
    },
    async byId(id) {
      const row = rows.get(id)
      return row ? { ...row } : null
    },
    async byTokenHash(tokenHash) {
      for (const row of rows.values()) if (row.tokenHash === tokenHash) return { ...row }
      return null
    },
    async consume(id, nowS) {
      const row = rows.get(id)
      if (!row || row.consumedAt !== null) return null
      row.consumedAt = nowS
      return { ...row }
    },
    async revoke(id, nowS) {
      const row = rows.get(id)
      if (!row || (row.revokedAt ?? null) !== null) return null
      row.revokedAt = nowS
      row.consumedAt ??= nowS
      return { ...row }
    },
    async spendRef(id, nowS) {
      const row = rows.get(id)
      if (!row || row.ref == null || (row.refSpentAt ?? null) !== null || (row.revokedAt ?? null) !== null) return null
      row.refSpentAt = nowS
      return row.ref
    },
    async bumpAttempts(id) {
      const row = rows.get(id)
      if (!row) return 0
      row.attempts += 1
      return row.attempts
    },
    async countSince(email, sinceS) {
      let n = 0
      for (const row of rows.values()) if (row.email === email && row.createdAt >= sinceS) n++
      return n
    },
    async countSinceByIp(ipHash, sinceS) {
      let n = 0
      for (const row of rows.values()) if (row.ipHash === ipHash && row.createdAt >= sinceS) n++
      return n
    },
  }
}

export interface MemoryAssetStore extends AssetStore {
  rows: Map<string, StoredAsset>
}

export function memoryAssetStore(): MemoryAssetStore {
  const rows = new Map<string, StoredAsset>()
  return {
    rows,
    async put(bytes, type) {
      const id = generateId()
      rows.set(id, { bytes, type })
      return id
    },
    async get(id) {
      return rows.get(id) ?? null
    },
    async del(id) {
      rows.delete(id)
    },
  }
}

export interface MemoryAudit extends AuditSink {
  events: AccessEvent[]
}

export function memoryAudit(): MemoryAudit {
  const events: AccessEvent[] = []
  return { events, log: async e => void events.push(e) }
}
