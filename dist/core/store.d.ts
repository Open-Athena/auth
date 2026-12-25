/**
 * The store interface `core` depends on. Adapters (see `src/adapters/d1.ts`)
 * are pure row I/O: they map columns to `Grant` and back, and implement exactly
 * one piece of logic — the atomic `redeem` compare-and-swap, which has to live
 * in SQL to be race-free. Every other rule (expiry, revocation, scopes) stays
 * in core so there is one copy of it per rule, not one per backend.
 */
import type { PendingAuth } from './email-codes.js';
import type { Profile } from './profile.js';
import type { AccessRequest, RequestStatus } from './requests.js';
import type { Grant, GrantPatch, NewGrant } from './types.js';
export interface GrantListOpts {
    includeRevoked?: boolean;
    /** Default true, matching `includeRevoked`: a disabled link is still history. */
    includeDisabled?: boolean;
    /**
     * Only grants minted by this identity. Multi-tenant apps (and the demo's
     * per-visitor sandbox) use it to keep one admin out of another's links.
     */
    createdBy?: string;
}
export interface GrantStore {
    byId(id: string): Promise<Grant | null>;
    byTokenHash(tokenHash: string): Promise<Grant | null>;
    insert(grant: Grant, tokenHash: string): Promise<void>;
    /**
     * Atomically claim one redemption: increment `redeems` and stamp
     * `first_used_at`/`last_used_at`, but only if the grant is still unrevoked,
     * unexpired, and under `max_redeems`. Returns the updated grant, or null if
     * the guard failed. Must be a single statement — a read-then-write here would
     * let two concurrent opens both pass a `max_redeems: 1` check.
     */
    redeem(id: string, nowS: number): Promise<Grant | null>;
    /**
     * Best-effort "last seen" stamp on a request that reused an existing session.
     * May skip the write if the grant was already touched within `minIntervalS`,
     * so a chatty SPA doesn't turn every fetch into a DB write.
     */
    touch(id: string, nowS: number, minIntervalS: number): Promise<void>;
    /** Returns false if the grant was already revoked or does not exist. */
    revoke(id: string, nowS: number): Promise<boolean>;
    /**
     * Set or clear `disabled_at`. Returns false if the grant doesn't exist or is
     * revoked — revocation is final, so re-enabling past it must not be possible.
     */
    setDisabled(id: string, nowS: number | null): Promise<boolean>;
    /** Apply a patch; returns the updated grant, or null if there is no such grant. */
    update(id: string, patch: GrantPatch): Promise<Grant | null>;
    /**
     * Re-key a grant: replace its `token_hash` (so the old raw link stops
     * resolving) on the same row, keeping subject/scopes/expiry/audit intact.
     * When `sessionsInvalidBefore` is non-null, also stamp the rotation epoch so
     * sessions minted before it are booted; null leaves any existing epoch as-is
     * and existing sessions untouched. Guarded on the grant existing and not
     * revoked (revocation is terminal); returns the updated grant, or null.
     */
    rotate(id: string, newTokenHash: string, sessionsInvalidBefore: number | null): Promise<Grant | null>;
    /** The sealed kept key and the current hash, or null when none is kept. `rotate` and `revoke` clear it. */
    keptToken(id: string): Promise<{
        tokenEnc: string;
        tokenHash: string;
    } | null>;
    /**
     * Keep (or with null, forget) a grant's sealed key, only while `tokenHash` is still its hash and it isn't revoked,
     * so a key from before a rotation can't be kept. Returns whether it changed the row.
     */
    keepToken(id: string, tokenHash: string, tokenEnc: string | null): Promise<boolean>;
    list(opts?: GrantListOpts): Promise<Grant[]>;
}
export interface RequestListOpts {
    status?: RequestStatus;
    limit?: number;
}
export interface RequestStore {
    byId(id: string): Promise<AccessRequest | null>;
    /** The open request for this address, if any — so a re-visit doesn't pile up duplicates. */
    pendingByEmail(email: string): Promise<AccessRequest | null>;
    insert(request: AccessRequest, ipHash: string | null): Promise<void>;
    /** Records the decision; returns null if the row was already decided by someone else. */
    decide(id: string, decision: {
        status: RequestStatus;
        decidedBy: string;
        grantId: string | null;
        nowS: number;
    }): Promise<AccessRequest | null>;
    /**
     * Overwrite an existing decision, guarded on the status it is replacing.
     *
     * Separate from `decide` because that one is guarded on `status = 'pending'`
     * — the property that keeps two admins clicking approve at once from minting
     * two grants. Reversal needs the same compare-and-swap against a *decided*
     * row, so it gets its own method rather than loosening that guard.
     */
    reverse(id: string, decision: {
        from: RequestStatus;
        status: RequestStatus;
        decidedBy: string;
        grantId: string | null;
        nowS: number;
    }): Promise<AccessRequest | null>;
    list(opts?: RequestListOpts): Promise<AccessRequest[]>;
    /** Rate-limit support: requests from this email or IP since `sinceS`. */
    countSince(sinceS: number, by: {
        email?: string;
        ipHash?: string | null;
    }): Promise<number>;
}
/**
 * Self-set profiles, keyed by the principal's verified email. Pure row I/O:
 * the gate resolves the avatar (to a `data:` URI or `asset://` ref) and cleans
 * the name before handing a finished `Profile` to `put`, so a backend never has
 * to know how an avatar was sourced.
 */
export interface ProfileStore {
    get(email: string): Promise<Profile | null>;
    /** Upsert the row for `profile.email`. Never writes `slackEmoji` (an existing one is kept). */
    put(profile: Profile): Promise<void>;
    del(email: string): Promise<void>;
    /**
     * Set (or clear, with null) a person's Slack emoji, already normalized. Creates a row ahead of their first sign-in
     * when there's none: no name, no photo yet (`AVATAR_SEED_PENDING`), `updatedAt` 0 so the self-edit throttle doesn't
     * apply to it. Optional: a store without it has no emoji.
     */
    setSlackEmoji?(email: string, emoji: string | null): Promise<void>;
}
/**
 * Pending email-code sign-ins (`core/email-codes.ts`). Pure row I/O; the flow
 * logic — hashing, expiry, attempt caps, single-use — lives in core, so a
 * backend implements only storage and the one atomic `consume`.
 */
export interface PendingAuthStore {
    insert(row: PendingAuth): Promise<void>;
    byId(id: string): Promise<PendingAuth | null>;
    byTokenHash(tokenHash: string): Promise<PendingAuth | null>;
    /**
     * Atomically stamp `consumed_at` iff it is still null. Returns the row when
     * this call won the claim, else null — the single-use guarantee, in SQL, so a
     * clicked link and a typed code can't both mint a session.
     */
    consume(id: string, nowS: number): Promise<PendingAuth | null>;
    /**
     * Stamp `revoked_at` (and `consumed_at`, if the link is still unused) iff the row isn't already revoked. Returns the
     * row when this call revoked it; null when it's absent or was already revoked. A session minted from it ends on its
     * next request (see `GateOptions.emailSignIns`).
     */
    revoke(id: string, nowS: number): Promise<PendingAuth | null>;
    /**
     * Spend the sign-in's `ref`: stamp `refSpentAt` iff it has a ref, the ref is unspent and the sign-in isn't revoked.
     * Returns the ref when this call spent it, else null: the single-use guarantee behind `gate.consumeRef`. Optional; a
     * store without it can't take a `ref` at `start`.
     */
    spendRef?(id: string, nowS: number): Promise<string | null>;
    /** Increment the wrong-guess counter; returns the new count. */
    bumpAttempts(id: string): Promise<number>;
    /** Rate-limit support: rows created for this address at or after `sinceS`. */
    countSince(email: string, sinceS: number): Promise<number>;
    /** Rate-limit support: rows created from this hashed IP at or after `sinceS`. */
    countSinceByIp(ipHash: string, sinceS: number): Promise<number>;
}
/** One allowed identity: an email, the scopes it earns, and where the row came from. */
export interface AllowEntry {
    /** Stored lowercased. */
    email: string;
    scopes: string[];
    /**
     * Provenance. `manual` for a hand-added row; `sync:<group>` for one a
     * directory sync owns. `replaceSource` keys off this so a `board@` pull can
     * refresh its own membership without touching hand-added guests.
     */
    source: string;
    note: string | null;
    /** The admin email (or sync job name) that wrote the row. */
    addedBy: string | null;
    updatedAt: number;
}
/**
 * A per-email allowlist the SSO policy consults (`allowlistPolicy`). This is
 * where specs/overview.md's "allowlist as a DB table" option lands, and the
 * substrate under specs/done/saml-groups.md's directory-sync tier: rows arrive
 * by hand (the admin panel) or out of band (a group sync), and the policy only
 * reads. Pure row I/O — no auth logic lives here.
 */
export interface AllowlistStore {
    /**
     * Scopes for this email if it is listed, else null — the hot path the policy
     * calls on every SSO sign-in. Callers pass an already-lowercased address.
     */
    lookup(email: string): Promise<string[] | null>;
    list(): Promise<AllowEntry[]>;
    /** Upsert by email (case-folded). */
    put(entry: AllowEntry): Promise<void>;
    /** Returns false if there was no such row. */
    remove(email: string): Promise<boolean>;
    /**
     * Atomically replace every row of `source` with `entries` — the sync
     * primitive. A directory pull for `sync:board@…` deletes the rows it wrote
     * last time and inserts the current membership in one transaction, leaving
     * `manual` (and other sources') rows untouched. `entries` whose `source`
     * differs from the argument are rejected, so a sync can't smuggle a row into
     * a source it doesn't own.
     */
    replaceSource(source: string, entries: AllowEntry[]): Promise<void>;
}
/** What an admin view needs to answer "what happened to Bob's link?". */
export interface GrantActivity {
    grantId: string;
    /** Distinct `ip_hash` values seen — the forwarding signal, per share-links §3. */
    distinctIps: number;
    countries: string[];
    views: number;
    firstSeen: number | null;
    lastSeen: number | null;
    topPaths: {
        path: string;
        views: number;
    }[];
    /**
     * Fetches by link-preview bots (`preview` rows, plus older `redeem` rows whose user-agent `previewBot` names, read
     * that way rather than rewritten). They're left out of `distinctIps`, `countries` and the dates.
     */
    previews: number;
    /** The bots behind `previews`, most first: `Slack`, `Google`. */
    previewBots: string[];
    /** Of the link's `redeems`, how many were preview bots before previews stopped redeeming: subtract for people. */
    botRedeems: number;
    /** Staff who opened the link while signed in (`staff-click` rows), most first; left out of clients and countries. */
    staffClicks: string[];
}
export interface AuditQuery {
    activity(grantId: string): Promise<GrantActivity>;
    /** Most recent events, newest first. `grantId` narrows to one link's trail. */
    recent(opts?: {
        grantId?: string;
        createdBy?: string;
        limit?: number;
    }): Promise<StoredEvent[]>;
}
/** An `access_log` row as read back out. */
export interface StoredEvent {
    id: number;
    ts: number;
    event: string;
    grantId: string | null;
    sessionSub: string | null;
    path: string | null;
    reason: string | null;
    country: string | null;
    city: string | null;
    region: string | null;
    asOrg: string | null;
    ua: string | null;
    /** The keyed hash of the client's address: equal across one client's rows, unreadable as an address. */
    ipHash: string | null;
    referer: string | null;
}
/** Convenience: what a store needs from `mintGrant` before it has an id/timestamps. */
export type GrantDraft = NewGrant;
