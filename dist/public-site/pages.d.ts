/**
 * A public site's telemetry, for its admins: server-rendered pages (no script), so a site with no sign-in and no admin
 * UI of its own needs nothing but the mount.
 *
 *   GET  <base>                 bursts (visits), newest first             ?before=<cursor>
 *   GET  <base>/bursts/:id      one burst: its lines, its sessions
 *   GET  <base>/sessions/:sid   one session's event timeline (the session log)
 *   GET  <base>/errors          errors by fingerprint                     ?days=7 &page=
 *   GET  <base>/errors/:fp      one fingerprint's occurrences             ?before=<cursor>
 *   POST <base>/signout
 */
import type { ActivityStore } from '../activity/types.js';
import type { SessionLogStore } from '../session-log/store.js';
import type { AdminAccess } from './admin.js';
export interface PagesOptions {
    db: D1Database;
    activity: Pick<ActivityStore, 'get'>;
    sessions: Pick<SessionLogStore, 'sessionDetail'>;
    admin: AdminAccess | null;
    base: string;
    timeZone: string;
    /** Configuration problems, shown on every page. */
    problems: readonly string[];
}
export declare const PAGE_SIZE = 50;
/** `2026-12-24 14:05 EST` in the site's zone (`ts` in seconds); with `seconds`, `14:05:09` (`ts` in milliseconds). */
export declare function fmtTime(ts: number, timeZone: string, o?: {
    seconds?: boolean;
}): string;
export declare function telemetryPages(o: PagesOptions): (req: Request) => Promise<Response | null>;
