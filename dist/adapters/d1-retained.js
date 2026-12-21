import { serializeSelectionContext } from '../core/selection-context.js';
import { RetainedLoginError } from '../core/retained.js';
function integer(value, positive = false) {
    if (!Number.isSafeInteger(value) || Object.is(value, -0) || value < (positive ? 1 : 0)) {
        throw new TypeError('Invalid retained integer');
    }
}
function id(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 256)
        throw new TypeError('Invalid retained ID');
}
function binding(input, now) {
    id(input.gateId);
    id(input.browserSetId);
    id(input.handleHash);
    integer(now);
}
function expectedFor(input, now) {
    binding(input, now);
    serializeSelectionContext(input.expected);
    if (input.expected.browserSetId !== input.browserSetId)
        throw new TypeError('Mismatched browser context');
}
/** A principal in the session-cookie format, as the table's CHECK accepts it. */
function principal(sub) {
    if (typeof sub !== 'string' || sub.length > 512 || !/^[eg]:./.test(sub))
        throw new TypeError('Invalid retained principal');
}
function pending(input, now) {
    expectedFor(input, now);
    id(input.pendingId);
    id(input.grantId);
    id(input.tokenHash);
}
/** The retained-login registry on D1: requires root migrations 0003/0004 (and 0011) plus
 * migrations/retained-login/0001_admission.sql and transactional D1 batch.
 * No read/independent-write completion, compensations or network policy callbacks.
 * Hard storage quotas count expired rows too until `cleanup` removes them.
 * Admission counts successful allocations only; its two rows per trusted gate
 * persist independently of cleanup. All writers must use the same configuration.
 */
export function d1RetainedStore(db, suppliedLimits) {
    const limits = { admissionWindowS: 60, gateBootstrapsPerWindow: 120, gatePendingsPerWindow: 240, ...suppliedLimits };
    for (const value of Object.values(limits))
        integer(value, true);
    // Validate required fields even when an untyped caller omits them.
    for (const key of ['sessions', 'pending', 'gateBrowserSets', 'gatePending', 'browserTtlS',
        'pendingTtlS', 'retryTtlS', 'defaultSessionTtlS', 'admissionWindowS',
        'gateBootstrapsPerWindow', 'gatePendingsPerWindow'])
        integer(limits[key], true);
    const sql = (text, ...args) => db.prepare(text).bind(...args);
    const liveBrowser = `b.id = ? AND b.gate_id = ? AND b.handle_hash = ? AND b.expires_at > ?`;
    const expectedBrowser = `${liveBrowser} AND b.active_session_id IS ? AND b.selection_version = ?
    AND b.selection_version < 9007199254740991`;
    const browserArgs = (i, now) => [i.browserSetId, i.gateId, i.handleHash, now];
    const contextArgs = (i, now) => [...browserArgs(i, now), i.expected.sessionId, i.expected.version];
    const liveSession = `s.revoked_at IS NULL AND s.expires_at > ? AND g.revoked_at IS NULL
    AND (g.sessions_invalid_before IS NULL OR s.issued_at >= g.sessions_invalid_before)
    AND (g.expiry_ends_sessions = 0 OR g.expires_at IS NULL OR g.expires_at > ?)`;
    const context = (browserSetId) => sql(`SELECT id AS browserSetId, active_session_id AS sessionId,
    selection_version AS version FROM retained_browser_sets WHERE id = ?`, browserSetId);
    // Used only inside the allocation batches below. A single row is overwritten
    // on forward rollover, never reset on backward clock movement or cleanup.
    const admission = (gateId, kind, now) => {
        const start = now - now % limits.admissionWindowS;
        const max = kind === 'bootstrap' ? limits.gateBootstrapsPerWindow : limits.gatePendingsPerWindow;
        const attempt = crypto.randomUUID();
        const room = `NOT EXISTS (SELECT 1 FROM retained_admission WHERE gate_id = ? AND kind = ?
      AND (window_start > ? OR (window_start = ? AND used >= ?)))`;
        const args = [gateId, kind, start, start, max];
        const own = `gate_id = ? AND kind = ? AND attempt_id = ?`;
        const ownArgs = [gateId, kind, attempt];
        return {
            room, args, own, ownArgs,
            claim: (eligible, eligibleArgs) => sql(`INSERT INTO retained_admission
        (gate_id, kind, window_start, used, attempt_id, stage)
        SELECT ?, ?, ?, 1, ?, 0 WHERE (${eligible}) AND ${room}
        ON CONFLICT(gate_id, kind) DO UPDATE SET window_start = excluded.window_start,
          used = CASE WHEN retained_admission.window_start = excluded.window_start THEN retained_admission.used + 1 ELSE 1 END,
          attempt_id = excluded.attempt_id, stage = 0`, gateId, kind, start, attempt, ...eligibleArgs, ...args),
            finish: () => sql(`UPDATE retained_admission SET stage = CASE WHEN changes() = 1 THEN 1 ELSE -1 END
        WHERE ${own}`, ...ownArgs),
            // A scalar assertion still aborts the batch if a trigger unexpectedly
            // suppresses the final stage UPDATE itself. CASE evaluates only its arm.
            verify: () => sql(`SELECT CASE WHEN EXISTS (SELECT 1 FROM retained_admission WHERE ${own} AND stage != 1)
        THEN json('retained admission incomplete') ELSE 1 END AS complete`, ...ownArgs),
        };
    };
    const refuseAdmission = (error) => {
        if (error && error !== 'unavailable')
            throw new RetainedLoginError(error);
    };
    return {
        async browser(i, now) {
            id(i.gateId);
            id(i.handleHash);
            integer(now);
            return await sql(`SELECT id AS browserSetId, active_session_id AS activeSessionId, selection_version AS version,
        expires_at AS expiresAt FROM retained_browser_sets WHERE gate_id = ? AND handle_hash = ? AND expires_at > ?`, i.gateId, i.handleHash, now).first();
        },
        async sessions(i, now) {
            binding(i, now);
            const rows = await sql(`SELECT s.id, s.sub, s.issued_at AS issuedAt, s.expires_at AS expiresAt, s.src
        FROM retained_sessions s JOIN retained_browser_sets b ON b.id = s.browser_set_id
        WHERE ${liveBrowser} AND s.revoked_at IS NULL AND s.expires_at > ? ORDER BY s.issued_at, s.rowid`, ...browserArgs(i, now), now).all();
            return rows.results;
        },
        async pendings(i, now) {
            binding(i, now);
            const rows = await sql(`SELECT p.id, p.grant_id AS grantId, p.token_hash AS tokenHash, p.expires_at AS expiresAt
        FROM retained_pending p JOIN retained_browser_sets b ON b.id = p.browser_set_id
        WHERE ${liveBrowser} AND p.ready = 1 AND p.consumed_operation_id IS NULL AND p.expires_at > ?
        ORDER BY p.expires_at, p.id`, ...browserArgs(i, now), now).all();
            return rows.results;
        },
        async addSession(i, now) {
            expectedFor(i, now);
            id(i.sessionId);
            principal(i.sub);
            if (i.src !== undefined) {
                id(i.src);
                if (!i.sub.startsWith('e:'))
                    throw new TypeError('Only an email login names a sign-in');
            }
            integer(i.issuedAt);
            integer(i.expiresAt);
            if (i.expiresAt <= now || i.issuedAt > now)
                return null;
            if (typeof i.select !== 'boolean')
                throw new TypeError('Invalid selection mode');
            const grantId = i.sub.startsWith('g:') ? i.sub.slice(2) : null;
            const results = await db.batch([
                // Room is counted without the login this one replaces: re-signing in as
                // the same address never needs a free slot.
                sql(`INSERT INTO retained_sessions (id, browser_set_id, grant_id, issued_at, expires_at, sub, src)
          SELECT ?, b.id, ?, ?, ?, ?, ? FROM retained_browser_sets b WHERE ${expectedBrowser}
          AND (SELECT COUNT(*) FROM retained_sessions WHERE browser_set_id = b.id AND revoked_at IS NULL
            AND expires_at > ? AND sub != ?) < ?`, i.sessionId, grantId, i.issuedAt, i.expiresAt, i.sub, i.src ?? null, ...contextArgs(i, now), now, i.sub, limits.sessions),
                // The browser set moves to the new login if it's to be selected, or if
                // the login it replaces was the active one.
                sql(`UPDATE retained_browser_sets AS b SET
          active_session_id = CASE WHEN ? = 1 OR active_session_id IN (SELECT id FROM retained_sessions
            WHERE browser_set_id = b.id AND sub = ? AND id != ?) THEN ? ELSE active_session_id END,
          selection_version = selection_version + 1
          WHERE b.id = ? AND EXISTS (SELECT 1 FROM retained_sessions WHERE id = ? AND browser_set_id = b.id)`, i.select ? 1 : 0, i.sub, i.sessionId, i.sessionId, i.browserSetId, i.sessionId),
                sql(`UPDATE retained_sessions SET revoked_at = ? WHERE browser_set_id = ? AND sub = ? AND id != ?
          AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM retained_sessions WHERE id = ? AND browser_set_id = ?)`, now, i.browserSetId, i.sub, i.sessionId, i.sessionId, i.browserSetId),
                context(i.browserSetId),
            ]);
            return results[0].meta.changes === 1 ? (results[3].results[0] ?? null) : null;
        },
        async commitEmail(i, now) {
            expectedFor(i, now);
            id(i.sessionId);
            id(i.proof.pendingId);
            id(i.proof.hash);
            const sub = `e:${i.proof.email}`;
            principal(sub);
            if (i.proof.kind !== 'link' && i.proof.kind !== 'code')
                throw new TypeError('Invalid email proof kind');
            if (i.proof.kind === 'code')
                integer(i.proof.maxAttempts, true);
            if (i.src !== undefined && i.src !== i.proof.pendingId)
                throw new TypeError("An email login names its proof's sign-in");
            integer(i.issuedAt);
            integer(i.expiresAt);
            integer(now + limits.retryTtlS);
            if (typeof i.select !== 'boolean')
                throw new TypeError('Invalid selection mode');
            if (i.expiresAt <= now || i.issuedAt > now)
                return { ok: false, error: 'email-proof-invalid' };
            const proofGuard = `p.id = ? AND p.email = ? AND p.consumed_at IS NULL AND p.expires_at > ?
        AND ${i.proof.kind === 'link' ? 'p.token_hash = ?' : 'p.code_hash = ? AND p.attempts < ?'}`;
            const proofArgs = [i.proof.pendingId, i.proof.email, now, i.proof.hash,
                ...(i.proof.kind === 'code' ? [i.proof.maxAttempts] : [])];
            const room = `(SELECT COUNT(*) FROM retained_sessions WHERE browser_set_id = ?
        AND revoked_at IS NULL AND expires_at > ? AND sub != ?) < ?`;
            const roomArgs = [i.browserSetId, now, sub, limits.sessions];
            const attempt = crypto.randomUUID();
            const own = `attempt_id = ?`;
            const op = `SELECT * FROM retained_operations WHERE ${own}`;
            const stage = (n) => sql(`UPDATE retained_operations
        SET stage = CASE WHEN changes() = 1 THEN ? ELSE -1 END WHERE ${own}`, n, attempt);
            const results = await db.batch([
                // Diagnose under the same transaction as the claim: a proof race is not
                // capacity, and a refused claim cannot burn proof or change selection.
                sql(`SELECT CASE
          WHEN NOT EXISTS (SELECT 1 FROM pending_auth p WHERE ${proofGuard}) THEN 'email-proof-invalid'
          WHEN NOT EXISTS (SELECT 1 FROM retained_browser_sets b WHERE ${expectedBrowser}) THEN 'selection_context_conflict'
          WHEN NOT (${room}) THEN 'retained-login-capacity' ELSE NULL END AS error`, ...proofArgs, ...contextArgs(i, now), ...roomArgs),
                sql(`INSERT INTO retained_operations
          (id, browser_set_id, gate_id, input_json, attempt_id, session_id, minted, committed_version, expires_at, stage)
          SELECT ?, b.id, b.gate_id, ?, ?, ?, 1, b.selection_version + 1, ?, 0
          FROM retained_browser_sets b WHERE ${expectedBrowser}
          AND EXISTS (SELECT 1 FROM pending_auth p WHERE ${proofGuard}) AND ${room}`, attempt, JSON.stringify(['email', i.proof.pendingId]), attempt, i.sessionId, now + limits.retryTtlS, ...contextArgs(i, now), ...proofArgs, ...roomArgs),
                sql(`UPDATE pending_auth AS p SET consumed_at = ? WHERE ${proofGuard} AND EXISTS (${op})`, now, ...proofArgs, attempt),
                stage(1),
                sql(`INSERT INTO retained_sessions (id, browser_set_id, grant_id, issued_at, expires_at, sub, src)
          SELECT session_id, browser_set_id, NULL, ?, ?, ?, ? FROM retained_operations WHERE ${own}`, i.issuedAt, i.expiresAt, sub, i.src ?? null, attempt),
                stage(2),
                sql(`UPDATE retained_browser_sets AS b SET
          active_session_id = CASE WHEN ? = 1 OR active_session_id IN (SELECT id FROM retained_sessions
            WHERE browser_set_id = b.id AND sub = ? AND id != ?) THEN ? ELSE active_session_id END,
          selection_version = selection_version + 1 WHERE ${expectedBrowser} AND EXISTS (${op})`, i.select ? 1 : 0, sub, i.sessionId, i.sessionId, ...contextArgs(i, now), attempt),
                stage(3),
                sql(`UPDATE retained_sessions SET revoked_at = ? WHERE browser_set_id = ? AND sub = ? AND id != ?
          AND revoked_at IS NULL AND EXISTS (${op})`, now, i.browserSetId, sub, i.sessionId, attempt),
                sql(`UPDATE retained_operations SET stage = 5 WHERE ${own} AND stage = 3
          AND EXISTS (SELECT 1 FROM pending_auth WHERE id = ? AND consumed_at = ?)
          AND EXISTS (SELECT 1 FROM retained_sessions WHERE id = retained_operations.session_id
            AND browser_set_id = retained_operations.browser_set_id AND sub = ? AND revoked_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM retained_sessions WHERE browser_set_id = retained_operations.browser_set_id
            AND sub = ? AND id != retained_operations.session_id AND revoked_at IS NULL)
          AND EXISTS (SELECT 1 FROM retained_browser_sets WHERE id = retained_operations.browser_set_id
            AND selection_version = retained_operations.committed_version)`, attempt, i.proof.pendingId, now, sub, sub),
                stage(5),
                sql(`SELECT b.id AS browserSetId, b.active_session_id AS sessionId, b.selection_version AS version
          FROM retained_operations o JOIN retained_browser_sets b ON b.id = o.browser_set_id
          WHERE o.attempt_id = ? AND o.stage = 5 AND ${liveBrowser}`, attempt, ...browserArgs(i, now)),
            ]);
            const error = results[0].results[0].error;
            if (error)
                return { ok: false, error };
            const selection = results[11].results[0];
            if (!selection)
                throw new Error('Email completion did not commit');
            return { ok: true, selection };
        },
        async select(i, now) {
            expectedFor(i, now);
            if (i.sessionId !== null)
                id(i.sessionId);
            const results = await db.batch([
                sql(`UPDATE retained_browser_sets AS b SET active_session_id = ?, selection_version = selection_version + 1
          WHERE ${expectedBrowser} AND (? IS NULL OR EXISTS (SELECT 1 FROM retained_sessions s
            WHERE s.id = ? AND s.browser_set_id = b.id AND s.revoked_at IS NULL AND s.expires_at > ?))`, i.sessionId, ...contextArgs(i, now), i.sessionId, i.sessionId, now),
                context(i.browserSetId),
            ]);
            return results[0].meta.changes === 1 ? (results[1].results[0] ?? null) : null;
        },
        async remove(i, now) {
            expectedFor(i, now);
            id(i.sessionId);
            const results = await db.batch([
                sql(`UPDATE retained_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL AND expires_at > ?
          AND browser_set_id IN (SELECT b.id FROM retained_browser_sets b WHERE ${expectedBrowser})`, now, i.sessionId, now, ...contextArgs(i, now)),
                // `changes()` is the removal's: the selection moves only if a login was removed.
                sql(`UPDATE retained_browser_sets SET
          active_session_id = CASE WHEN active_session_id = ? THEN NULL ELSE active_session_id END,
          selection_version = selection_version + 1 WHERE changes() = 1 AND id = ?`, i.sessionId, i.browserSetId),
                context(i.browserSetId),
            ]);
            return results[0].meta.changes === 1 ? (results[2].results[0] ?? null) : null;
        },
        async endBrowser(i, now) {
            binding(i, now);
            const results = await db.batch([
                sql(`UPDATE retained_sessions SET revoked_at = ? WHERE revoked_at IS NULL
          AND browser_set_id IN (SELECT b.id FROM retained_browser_sets b WHERE ${liveBrowser})`, now, ...browserArgs(i, now)),
                sql(`UPDATE retained_browser_sets AS b SET expires_at = ?, active_session_id = NULL,
          selection_version = selection_version + 1 WHERE ${liveBrowser} AND b.selection_version < 9007199254740991`, now, ...browserArgs(i, now)),
            ]);
            return results[1].meta.changes === 1;
        },
        async cleanup(now, limit = 200) {
            integer(now);
            integer(limit, true);
            const chunk = (table, where, ...args) => sql(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} LIMIT ?)`, ...args, limit);
            // Children before parents: a browser set goes only once nothing references it.
            const results = await db.batch([
                chunk('retained_operations', 'expires_at <= ?', now),
                chunk('retained_pending', 'expires_at <= ? OR consumed_operation_id IS NOT NULL', now),
                chunk('retained_sessions', 'revoked_at IS NOT NULL OR expires_at <= ?', now),
                chunk('retained_browser_sets', `expires_at <= ?
          AND NOT EXISTS (SELECT 1 FROM retained_sessions WHERE browser_set_id = retained_browser_sets.id)
          AND NOT EXISTS (SELECT 1 FROM retained_pending WHERE browser_set_id = retained_browser_sets.id)
          AND NOT EXISTS (SELECT 1 FROM retained_operations WHERE browser_set_id = retained_browser_sets.id)`, now),
            ]);
            return results.reduce((n, r) => n + (r.meta.changes ?? 0), 0);
        },
        async bootstrap(i, now) {
            binding(i, now);
            integer(now + limits.browserTtlS);
            const a = admission(i.gateId, 'bootstrap', now);
            const storage = `(SELECT COUNT(*) FROM retained_browser_sets WHERE gate_id = ?) < ?`;
            const storageArgs = [i.gateId, limits.gateBrowserSets];
            const results = await db.batch([
                sql(`SELECT CASE WHEN NOT (${storage}) THEN 'retained-storage-capacity'
          WHEN NOT (${a.room}) THEN 'retained-rate-limit' ELSE NULL END AS error`, ...storageArgs, ...a.args),
                a.claim(storage, storageArgs),
                sql(`INSERT INTO retained_browser_sets (id, gate_id, handle_hash, created_at, expires_at)
          SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM retained_admission WHERE ${a.own} AND stage = 0)`, i.browserSetId, i.gateId, i.handleHash, now, now + limits.browserTtlS, ...a.ownArgs),
                a.finish(),
                a.verify(),
            ]);
            refuseAdmission(results[0].results[0].error);
            if (results[2].meta.changes !== 1)
                throw new Error('Browser allocation did not commit');
            return true;
        },
        async createPending(i, now) {
            pending(i, now);
            integer(now + limits.pendingTtlS);
            const a = admission(i.gateId, 'pending', now);
            const eligible = `EXISTS (SELECT 1 FROM retained_browser_sets b JOIN grants g ON g.id = ?
        WHERE ${expectedBrowser} AND g.token_hash = ? AND g.revoked_at IS NULL
        AND g.disabled_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > ?)
        AND (SELECT COUNT(*) FROM retained_pending WHERE browser_set_id = b.id
          AND consumed_operation_id IS NULL AND expires_at > ?) < ?)`;
            const eligibleArgs = [i.grantId, ...contextArgs(i, now), i.tokenHash, now, now, limits.pending];
            const storage = `(SELECT COUNT(*) FROM retained_pending WHERE gate_id = ?) < ?`;
            const storageArgs = [i.gateId, limits.gatePending];
            const results = await db.batch([
                // Local capacity/context/proof refusals remain null/409, even while the
                // gate is under global pressure. Neither path can spend a redemption.
                sql(`SELECT CASE WHEN NOT (${eligible}) THEN 'unavailable'
          WHEN NOT (${storage}) THEN 'retained-storage-capacity'
          WHEN NOT (${a.room}) THEN 'retained-rate-limit' ELSE NULL END AS error`, ...eligibleArgs, ...storageArgs, ...a.args),
                a.claim(`${eligible} AND ${storage}`, [...eligibleArgs, ...storageArgs]),
                sql(`INSERT INTO retained_pending (id, browser_set_id, gate_id, grant_id, token_hash, expires_at, ready)
          SELECT ?, b.id, b.gate_id, g.id, g.token_hash, MIN(?, COALESCE(g.expires_at, ?)), 0
          FROM retained_browser_sets b JOIN grants g ON g.id = ?
          WHERE ${expectedBrowser} AND g.token_hash = ? AND g.revoked_at IS NULL
          AND g.disabled_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > ?)
          AND EXISTS (SELECT 1 FROM retained_admission WHERE ${a.own} AND stage = 0)`, i.pendingId, now + limits.pendingTtlS, now + limits.pendingTtlS, i.grantId, ...contextArgs(i, now), i.tokenHash, now, ...a.ownArgs),
                sql(`UPDATE retained_browser_sets AS b SET selection_version = selection_version + 1
          WHERE ${expectedBrowser} AND EXISTS (SELECT 1 FROM retained_pending WHERE id = ? AND ready = 0)
          AND EXISTS (SELECT 1 FROM retained_admission WHERE ${a.own} AND stage = 0)`, ...contextArgs(i, now), i.pendingId, ...a.ownArgs),
                sql(`UPDATE retained_pending SET ready = CASE WHEN changes() = 1 THEN 1 ELSE -1 END
          WHERE id = ? AND ready = 0 AND EXISTS (SELECT 1 FROM retained_admission WHERE ${a.own} AND stage = 0)`, i.pendingId, ...a.ownArgs),
                a.finish(),
                a.verify(),
                sql(`SELECT b.id AS browserSetId, b.active_session_id AS sessionId, b.selection_version AS version
          FROM retained_browser_sets b JOIN retained_pending p ON p.browser_set_id = b.id
          WHERE p.id = ? AND p.ready = 1 AND ${liveBrowser}
          AND EXISTS (SELECT 1 FROM retained_admission WHERE ${a.own} AND stage = 1)`, i.pendingId, ...browserArgs(i, now), ...a.ownArgs),
            ]);
            const error = results[0].results[0].error;
            refuseAdmission(error);
            if (error === 'unavailable')
                return null;
            const result = results[7].results[0];
            if (!result)
                throw new Error('Pending allocation did not commit');
            return { browserSetId: result.browserSetId, sessionId: result.sessionId, version: result.version };
        },
        async commitIncoming(i, now) {
            pending(i, now);
            id(i.operationId);
            id(i.newSessionId);
            if (typeof i.select !== 'boolean')
                throw new TypeError('Invalid selection mode');
            integer(now + limits.retryTtlS);
            integer(now + limits.defaultSessionTtlS);
            // Explicit key order: extra runtime properties cannot smuggle raw tokens
            // into persistence or change the operation identity. now is NOT retry input.
            const input = JSON.stringify([i.gateId, i.browserSetId, i.handleHash, i.pendingId, i.grantId,
                i.tokenHash, i.expected.sessionId, i.expected.version, i.newSessionId, i.select]);
            const attempt = crypto.randomUUID();
            const own = `attempt_id = ?`;
            const op = `SELECT * FROM retained_operations WHERE ${own}`;
            const assertStage = (stage, conditional = false) => sql(`UPDATE retained_operations
        SET stage = CASE WHEN changes() = 1 ${conditional ? 'OR minted = 0' : ''} THEN ? ELSE -1 END
        WHERE ${own}`, stage, attempt);
            const results = await db.batch([
                // Claim only after all initial guards pass. Global operation IDs prevent
                // reuse across browser/gate boundaries. A conflict never updates a row.
                sql(`INSERT INTO retained_operations
          (id, browser_set_id, gate_id, input_json, attempt_id, session_id, minted, committed_version, expires_at, stage)
          SELECT ?, b.id, b.gate_id, ?, ?, COALESCE(s.id, ?), s.id IS NULL, b.selection_version + 1, ?, 0
          FROM retained_browser_sets b JOIN retained_pending p ON p.browser_set_id = b.id
          JOIN grants g ON g.id = p.grant_id
          LEFT JOIN retained_sessions s ON s.id = (SELECT s.id FROM retained_sessions s
            WHERE s.browser_set_id = b.id AND s.grant_id = g.id AND ${liveSession} ORDER BY s.id LIMIT 1)
          WHERE ${expectedBrowser} AND p.id = ? AND p.gate_id = b.gate_id AND p.ready = 1
          AND p.grant_id = ? AND p.token_hash = ? AND g.token_hash = p.token_hash
          AND p.expires_at > ? AND p.consumed_operation_id IS NULL
          AND (s.id IS NOT NULL OR (g.revoked_at IS NULL AND g.disabled_at IS NULL
            AND (g.expires_at IS NULL OR g.expires_at > ?)
            AND (g.sessions_invalid_before IS NULL OR g.sessions_invalid_before <= ?)
            AND COALESCE(g.session_ttl, ?) BETWEEN 1 AND 9007199254740991 - ?
            AND (g.max_redeems IS NULL OR g.redeems < g.max_redeems)
            AND (SELECT COUNT(*) FROM retained_sessions WHERE browser_set_id = b.id
              AND revoked_at IS NULL AND expires_at > ?) < ?))
          ON CONFLICT(id) DO NOTHING`, i.operationId, input, attempt, i.newSessionId, now + limits.retryTtlS, now, now, ...contextArgs(i, now), i.pendingId, i.grantId, i.tokenHash, now, now, now, limits.defaultSessionTtlS, now, now, limits.sessions),
                sql(`UPDATE retained_pending SET consumed_operation_id = ? WHERE id = ? AND consumed_operation_id IS NULL
          AND EXISTS (${op})`, i.operationId, i.pendingId, attempt),
                assertStage(1),
                sql(`UPDATE grants SET redeems = redeems + 1, first_used_at = COALESCE(first_used_at, ?), last_used_at = ?
          WHERE id = ? AND token_hash = ? AND revoked_at IS NULL AND disabled_at IS NULL
          AND (expires_at IS NULL OR expires_at > ?) AND (max_redeems IS NULL OR redeems < max_redeems)
          AND EXISTS (${op} AND minted = 1)`, now, now, i.grantId, i.tokenHash, now, attempt),
                assertStage(2, true),
                sql(`INSERT INTO retained_sessions (id, browser_set_id, grant_id, issued_at, expires_at, sub)
          SELECT o.session_id, o.browser_set_id, g.id, ?, ? + COALESCE(g.session_ttl, ?), 'g:' || g.id
          FROM retained_operations o JOIN grants g ON g.id = ? WHERE o.attempt_id = ? AND o.minted = 1`, now, now, limits.defaultSessionTtlS, i.grantId, attempt),
                assertStage(3, true),
                sql(`UPDATE retained_browser_sets AS b SET
          active_session_id = CASE WHEN ? = 1 THEN (SELECT session_id FROM retained_operations WHERE ${own})
            ELSE active_session_id END, selection_version = selection_version + 1
          WHERE ${expectedBrowser} AND EXISTS (${op})`, i.select ? 1 : 0, attempt, ...contextArgs(i, now), attempt),
                assertStage(4),
                sql(`UPDATE retained_operations SET stage = 5 WHERE ${own} AND stage = 4
          AND EXISTS (SELECT 1 FROM retained_pending WHERE id = ? AND consumed_operation_id = retained_operations.id)
          AND EXISTS (SELECT 1 FROM retained_sessions WHERE id = retained_operations.session_id
            AND browser_set_id = retained_operations.browser_set_id)
          AND EXISTS (SELECT 1 FROM retained_browser_sets WHERE id = retained_operations.browser_set_id
            AND selection_version = retained_operations.committed_version)`, attempt, i.pendingId),
                assertStage(5),
                // This SELECT is inside the write transaction, not a potentially stale
                // post-commit read. Replays deliberately do not compare current version.
                sql(`SELECT o.session_id AS sessionId, o.committed_version AS committedVersion
          FROM retained_operations o JOIN retained_browser_sets b ON b.id = o.browser_set_id
          WHERE o.id = ? AND o.input_json = ? AND o.gate_id = ? AND o.stage = 5
          AND o.expires_at > ? AND ${liveBrowser}`, i.operationId, input, i.gateId, now, ...browserArgs(i, now)),
            ]);
            return results[11].results[0] ?? null;
        },
    };
}
