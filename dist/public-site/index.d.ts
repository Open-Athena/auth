import type { ActivityKinds } from '../activity/types.js';
import type { AppEvents } from '../core/session-log-shape.js';
import { type SessionLogCtx } from '../session-log/index.js';
import type { AdminAccess } from './admin.js';
import { type RateLimitBinding } from './visitor.js';
export { brokerAdmin, type AdminAccess, type BrokerAdminOptions } from './admin.js';
export { fmtTime, PAGE_SIZE, telemetryPages } from './pages.js';
export { d1Throttle, placeLabel, type RateLimitBinding, uaLabel, type Visitor, visitorOf } from './visitor.js';
export interface PublicSiteTelemetryOptions {
    /** The D1 database with `migrations/public-site/` applied. */
    db: D1Database;
    /** The site's public origin (`https://hbt.hccs.dev`): links in Slack point here, and a cron has no request to ask. */
    origin: string;
    /** Keys the daily visitor hash: a random secret (32+ bytes), never shown or logged. Unset: nothing is logged. */
    secret: string | undefined;
    /** Where visits are posted. Unset, or an empty token or channel: kept in D1, not posted. */
    slack?: {
        token: string | undefined;
        channel: string | undefined;
        id?: string;
    } | null;
    /** Who may read (`brokerAdmin`, or your own). Unset: the admin pages and `/api/activity` refuse everyone. */
    admin?: AdminAccess | null;
    /** Times in Slack and the admin pages. Default `America/New_York`. */
    timeZone?: string;
    /** Days kept (default 30). */
    retainDays?: number;
    /** One error's line in full in at most `perFingerprint` visits per `windowS` (default 10 per 24 h); per kind too. */
    caps?: {
        perFingerprint?: number;
        windowS?: number;
        kinds?: Readonly<Record<string, number>>;
    };
    /** Slack sends per minute (default 10), and the waiting visits past which one notice replaces them (default 30). */
    ceiling?: {
        perMinute?: number;
        backlog?: number;
    };
    /** Batches per client per minute (default 30, counted in D1), or a Workers rate-limiting binding. */
    throttle?: {
        perMinute?: number;
    } | RateLimitBinding;
    /** App events the site logs (`slog('movie.queued', …)`), as `sessionLogRoutes` takes them. */
    appEvents?: AppEvents;
    /** Activity kinds beyond the defaults (see `DEFAULT_ACTIVITY_KINDS`). */
    kinds?: ActivityKinds;
    paths?: {
        sessionLog?: string;
        activity?: string;
        admin?: string;
    };
}
export interface PublicSiteTelemetry {
    /** The telemetry routes (and the admin access's own): a Response, or null for every other path. */
    fetch(req: Request, ctx?: SessionLogCtx): Promise<Response | null>;
    /** The cron's work: post what's waiting, and age out what's past retention. */
    scheduled(): Promise<void>;
    /** What's misconfigured (empty when nothing is). */
    problems: readonly string[];
}
export declare function publicSiteTelemetry(o: PublicSiteTelemetryOptions): PublicSiteTelemetry;
