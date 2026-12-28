import { isErrorEvent } from '../core/session-log-shape.js';
import { activityInteger, activityPath, activityText } from './shape.js';
/** Use only a trusted server identity. The private grant memo is deliberately not used as a recipient name. */
export function activityActorFromAuth(auth) {
    return auth.kind === 'sso'
        ? { id: `email:${auth.email}`, name: auth.subject?.name?.trim() || auth.email, via: 'sso' }
        : {
            id: `grant:${auth.grant.id}`,
            name: auth.grant.subject?.name?.trim() || auth.grant.email || 'Unnamed recipient',
            // A service link's activity is reported only when notable (`activityFeed`'s `service` option).
            via: auth.grant.service ? 'service' : 'grant',
        };
}
/** An error event's line: its message, or a failed request's method, path (no query) and status or failure. */
function errorLine(e) {
    if (e.msg !== undefined)
        return String(e.msg);
    if (e.k !== 'api')
        return `${e.k}${e.s !== undefined ? ` ${e.s}` : ''}`;
    const req = `${typeof e.m === 'string' ? e.m : 'GET'} ${String(e.u ?? '').split(/[?#]/)[0]}`;
    return e.s ? `${req} ${e.s}` : `${req}: ${typeof e.err === 'string' ? e.err : 'failed'}`;
}
function sessionEvent(event, receivedMs) {
    const { k } = event;
    if (k === 'dropped')
        return null;
    if (isErrorEvent(event, receivedMs))
        return { kind: 'error', line: errorLine(event).slice(0, 2000) };
    if (k === 'start' || k === 'nav') {
        const path = typeof event.u === 'string' ? activityPath(event.u) : undefined;
        return { kind: k === 'start' ? 'view' : 'nav', line: path, path };
    }
    if (k === 'click')
        return { kind: 'click', line: String(event.l ?? event.n ?? 'click').slice(0, 2000) };
    return null;
}
/** A Vite-style content hash before an extension (`index-DLIQzlIj.js`, `chunk.a1b2c3d4.css`). */
const ASSET_HASH = /([A-Za-z0-9_]+)[-.][A-Za-z0-9_-]{8,}(\.(?:m?js|css)\b)/g;
/** A URL's query and fragment. */
const URL_QUERY = /(https?:\/\/[^\s?#'"()]+)[?#][^\s'"()]*/g;
/** Long hex or UUID-ish runs: ids, never part of what failed. */
const LONG_ID = /\b[0-9a-f]{8,}(?:-[0-9a-f]{4,})*\b/gi;
/** What stays the same across visits and deploys: no query strings, asset hashes, ids, line:column, or this origin. */
function normalized(text, origin) {
    return text.split(origin).join('')
        .replace(URL_QUERY, '$1')
        .replace(ASSET_HASH, '$1$2')
        .replace(/(\.(?:m?js|css)):\d+(?::\d+)?/g, '$1')
        .replace(LONG_ID, '#')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 300);
}
/** The first stack frame in the app's own files (this origin, or a root-relative path), as a hash-free path. */
function ownFrame(stack, origin) {
    // Every line: Chrome's stack leads with the message, Firefox's and Safari's with the top frame.
    for (const line of stack.split('\n')) {
        const m = /((?:https?:\/\/[^\s()]+?)|(?:\/[^\s()]+?))(?::\d+){1,2}\)?\s*$/.exec(line.trim());
        if (!m)
            continue;
        const url = m[1];
        if (url.startsWith('/') || url.startsWith(`${origin}/`))
            return normalized(url.startsWith('/') ? url : url.slice(origin.length), origin);
    }
    return null;
}
/**
 * A client error's fingerprint: its kind, its message and its first frame in the app's own assets, with query strings,
 * asset hashes, ids and line:column taken out, so the same failure in any visit, and after a redeploy, shares one. A
 * failed request's is its method, status and path. 16 hex characters of a SHA-256.
 */
export async function errorFingerprint(e, origin) {
    const text = (v) => (typeof v === 'string' ? v : '');
    const parts = e.k === 'api'
        ? ['api', String(e.s ?? ''), text(e.m), normalized(text(e.u).split(/[?#]/)[0].replace(/\/\d+(?=\/|$)/g, '/#'), origin)]
        : [String(e.k), normalized(text(e.msg), origin), ownFrame(text(e.st), origin) ?? (e.src ? normalized(text(e.src), origin) : '')];
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(parts)));
    return [...new Uint8Array(digest).slice(0, 8)].map(b => b.toString(16).padStart(2, '0')).join('');
}
/** Structurally compatible with sessionLogRoutes' onStored/onPurge; session retention remains independent. */
export function sessionLogActivity(feed, options) {
    const now = options.now ?? (() => Math.floor(Date.now() / 1000));
    return {
        async onStored(input) {
            const actor = await options.actor(input);
            if (!actor)
                return;
            const { batch, req } = input;
            const receipt = now();
            const client = (await options.client?.(input)) ?? null;
            // Stable per-event keys allow safe retry after partially bridging a stored batch.
            const origin = options.origin ?? new URL(req.url).origin;
            for (const [index, event] of batch.events.entries()) {
                const mapped = (options.event ?? sessionEvent)(event, receipt * 1000);
                if (!mapped)
                    continue;
                // An error's fingerprint, unless the mapping gave one (kept only by a feed with caps).
                const fp = mapped.fp ?? (mapped.kind === 'error' && isErrorEvent(event, receipt * 1000) ? await errorFingerprint(event, origin) : undefined);
                await feed.record({
                    ...mapped,
                    ...(fp ? { fp } : {}),
                    id: `session:${JSON.stringify([origin, batch.sid, batch.pid, batch.seq, index])}`,
                    actor,
                    origin,
                    ts: Math.min(receipt, Math.floor(event.t / 1000)),
                    sessionId: batch.sid,
                    ...(client ? { client } : {}),
                });
            }
        },
        async onPurge(cutoffS) { await feed.purge(cutoffS); },
    };
}
/**
 * An access row's client fingerprint: SHA-256 of its IP hash (already an HMAC, never an address) and user agent,
 * first 16 bytes. Null when the row has neither.
 */
async function accessClient(event) {
    if (!event.ipHash && !event.ua)
        return null;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([event.ipHash ?? null, event.ua ?? null])));
    return [...new Uint8Array(digest).slice(0, 16)].map(b => b.toString(16).padStart(2, '0')).join('');
}
/**
 * Replay an accepted access-log row with its stable database ID (namespace it
 * when combining stores). Not an AuditSink wrapper: that interface has no row
 * ID or insert outcome, so it cannot safely mirror the access store's dedupe.
 * Browser and access views are independent observations; choose which to feed
 * for overlapping routes. No attempt is made to guess cross-source equality.
 */
export function accessLogActivity(feed, options) {
    return async (id, event) => {
        activityText(id, 'access row id', 256);
        activityInteger(event.ts, 'access timestamp');
        const actor = await options.actor(event);
        if (!actor)
            return null;
        const path = event.path ? activityPath(event.path) : undefined;
        const client = await accessClient(event);
        const denied = event.event === 'deny';
        const preview = event.event === 'preview';
        return feed.record({
            id: `access:${JSON.stringify([options.origin, id])}`,
            actor,
            origin: options.origin,
            ts: event.ts,
            // `staff`: a signed-in staff member opened the link. Off unless the app declares the kind.
            kind: event.event === 'view' ? 'view' : denied ? 'denied' : preview ? 'preview' : event.event === 'staff-click' ? 'staff' : 'access',
            line: denied || preview
                ? `${event.reason ?? (denied ? 'refused' : 'bot')}${path ? ` ${path}` : ''}`
                : `${event.event}${path ? ` ${path}` : ''}`,
            path,
            ...(client ? { client } : {}),
        });
    };
}
