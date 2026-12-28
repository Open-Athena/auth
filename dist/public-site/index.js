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
import { activityFeed, CAP_PER_FINGERPRINT, CAP_WINDOW_S, sessionLogActivity } from '../activity/index.js';
import { slackActivitySink } from '../activity/slack.js';
import { activityRoutes } from '../activity/routes.js';
import { d1ActivityStore } from '../adapters/d1-activity.js';
import { d1SessionLogStore } from '../adapters/d1-session-log.js';
import { sessionLogRoutes } from '../session-log/index.js';
import { telemetryPages } from './pages.js';
import { d1Throttle, visitorOf } from './visitor.js';
export { brokerAdmin } from './admin.js';
export { fmtTime, PAGE_SIZE, telemetryPages } from './pages.js';
export { d1Throttle, placeLabel, uaLabel, visitorOf } from './visitor.js';
/** Problems already logged by this isolate, so each is logged once, not per request. */
const logged = new Set();
const DEFAULT_PATHS = { sessionLog: '/api/session-log', activity: '/api/activity', admin: '/admin/telemetry' };
export function publicSiteTelemetry(o) {
    const problems = [];
    const paths = { ...DEFAULT_PATHS, ...o.paths };
    const timeZone = o.timeZone ?? 'America/New_York';
    const retainDays = o.retainDays ?? 30;
    let origin = null;
    try {
        const u = new URL(o.origin);
        if (u.origin !== o.origin || !['http:', 'https:'].includes(u.protocol))
            throw new Error();
        origin = u.origin;
    }
    catch {
        problems.push(`origin ${JSON.stringify(o.origin)} isn't an http(s) origin: Slack posts carry no links`);
    }
    const secret = o.secret ?? '';
    if (secret.length < 16)
        problems.push('the visitor secret is unset or shorter than 16 characters: nothing is logged');
    if (!o.admin)
        problems.push('no admin access: the admin pages and /api/activity refuse everyone');
    problems.push(...(o.admin?.problems ?? []));
    const link = (path) => (origin ? `${origin}${path}` : null);
    const sinks = [];
    if (o.slack) {
        const { token, channel } = o.slack;
        if (!token?.trim())
            problems.push('the Slack token is empty: visits are kept, not posted');
        else if (!channel?.trim())
            problems.push('the Slack channel is empty: visits are kept, not posted');
        else {
            sinks.push(slackActivitySink({
                id: o.slack.id ?? 'slack', staffOnly: true, token, channel, timeZone,
                eventHref: line => (line.path ? link(line.path) : null),
                sessionHref: sid => link(`${paths.admin}/sessions/${sid}`),
                burstHref: b => link(`${paths.admin}/bursts/${encodeURIComponent(b.id)}`),
            }));
        }
    }
    for (const p of problems) {
        if (!logged.has(p)) {
            logged.add(p);
            console.error(`telemetry: ${p}`);
        }
    }
    const store = d1ActivityStore(o.db, { caps: true });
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
    });
    /** One hash per request, shared by `identify`, the actor and the throttle. */
    const visitors = new WeakMap();
    const visitor = (req) => {
        let v = visitors.get(req);
        if (!v) {
            v = visitorOf(req, secret);
            visitors.set(req, v);
        }
        return v;
    };
    const throttleOpt = o.throttle ?? {};
    const binding = 'limit' in throttleOpt ? throttleOpt : null;
    const counter = binding ? null : d1Throttle(o.db, throttleOpt.perMinute ?? 30);
    const requireAdmin = o.admin
        ? (req) => o.admin.requireAdmin(req)
        : async () => Response.json({ error: 'no admin access is configured' }, { status: 403, headers: { 'cache-control': 'no-store' } });
    const sessionStore = d1SessionLogStore(o.db);
    const hooks = sessionLogActivity(feed, {
        actor: async ({ who, req }) => who.via === 'sso' && who.email
            ? { id: `email:${who.email}`, name: who.email, via: 'sso' }
            : { id: (await visitor(req)).id, name: (await visitor(req)).name, via: 'public' },
        client: async ({ req }) => (await visitor(req)).id.slice('visitor:'.length),
        // The configured origin, not the request's (`http://` under `wrangler dev`, or a proxy's).
        ...(origin ? { origin } : {}),
    });
    const quiet = (what) => (e) => console.error(`telemetry: ${what}: ${e.message}`);
    const sessionLog = sessionLogRoutes({
        store: sessionStore,
        basePath: paths.sessionLog,
        onByDefault: true,
        retainDays,
        ...(o.appEvents ? { appEvents: o.appEvents } : {}),
        async identify(req) {
            if (secret.length < 16)
                return null;
            const admin = await o.admin?.viewer?.(req);
            if (admin)
                return { email: admin, via: 'sso' };
            return { email: null, via: 'public', subjectName: (await visitor(req)).name };
        },
        requireAdmin,
        async throttle(req) {
            const key = (await visitor(req)).id;
            return binding ? !(await binding.limit({ key })).success : counter.over(key);
        },
        // Each stored batch: its events into the feed, then a drain (the ceiling keeps Slack's rate in check).
        async onStored(e) {
            await hooks.onStored(e);
            await feed.flush(10).catch(quiet('posting'));
        },
        onPurge: hooks.onPurge,
    });
    const activity = activityRoutes({ feed, store, requireAdmin, basePath: paths.activity });
    const pages = telemetryPages({ db: o.db, activity: store, sessions: sessionStore, admin: o.admin ?? null, base: paths.admin, timeZone, problems });
    const ours = (path) => [paths.sessionLog, paths.activity, paths.admin].some(p => path === p || path.startsWith(`${p}/`));
    return {
        problems,
        async fetch(req, ctx) {
            try {
                return (await o.admin?.fetch?.(req)) ?? (await sessionLog(req, ctx)) ?? (await activity(req)) ?? (await pages(req));
            }
            catch (e) {
                quiet(new URL(req.url).pathname)(e);
                // Never the site's own routes: only a telemetry path answers for a telemetry failure.
                return ours(new URL(req.url).pathname) ? Response.json({ error: 'telemetry failed' }, { status: 500 }) : null;
            }
        },
        async scheduled() {
            await feed.flush(100).catch(quiet('posting'));
            const nowMs = Date.now();
            const cutoff = Math.floor(nowMs / 1000) - retainDays * 86_400;
            try {
                await sessionStore.purge(cutoff);
                for (let i = 0; i < 10; i++) {
                    const r = await feed.purge(cutoff);
                    if (!r.events && !r.bursts && !r.posts)
                        break;
                }
                await counter?.purge(nowMs);
            }
            catch (e) {
                quiet('purging')(e);
            }
        },
    };
}
