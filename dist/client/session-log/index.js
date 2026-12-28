/**
 * `@open-athena/auth/session-log/client`: the session log's boot shim, the only
 * part an app loads up front. `bootSessionLog` asks the endpoint whether this
 * tab logs right now; if so it imports the logger chunk (`./logger.js`) and
 * hands it the events raised meanwhile. Off (the default), it is one request
 * per page load and nothing else. Importing this module installs nothing: no
 * listener exists until `bootSessionLog` runs.
 *
 * `slog` is the app's hook for events the page can't see on its own: an app
 * event declared on the server (`appEvents`), or a built-in kind such as
 * `pick` from a custom picker.
 */
import { TRUNC } from '../../core/session-log-shape.js';
import { reported, wasReported } from './reported.js';
let sink = null;
let state = 'idle';
const early = [];
const EARLY_MAX = 20;
/** Record an event (a no-op while off; held briefly while the boot decides). */
export function slog(k, f = {}) {
    if (sink) {
        sink(k, f);
        return;
    }
    if ((state === 'pending' || state === 'idle') && early.length < EARLY_MAX)
        early.push({ t: Date.now(), k, ...f });
}
/** Whether a config answer means "log this tab now". */
export const shouldLog = (cfg, now = Date.now()) => !!cfg?.enabled && typeof cfg.until === 'number' && cfg.until > now;
/**
 * Decide, then start or stand down. Never throws and never delays the app:
 * call it without awaiting, once, at startup. Resolves to whether it started.
 */
export async function bootSessionLog(o) {
    if (state !== 'idle')
        return state === 'on';
    state = 'pending';
    const endpoint = o.endpoint ?? '/api/session-log';
    const onError = (e) => {
        const ee = e;
        if (!wasReported(ee.error))
            slog('error', { msg: String(ee.message || ee.error).slice(0, TRUNC.msg) });
    };
    const onReject = (e) => slog('reject', { msg: String(e.reason).slice(0, TRUNC.msg) });
    addEventListener('error', onError);
    addEventListener('unhandledrejection', onReject);
    let cfg = null;
    try {
        const r = await fetch(endpoint, { credentials: 'same-origin', cache: 'no-store' });
        if (r.ok)
            cfg = await r.json();
    }
    catch {
        // Off.
    }
    removeEventListener('error', onError);
    removeEventListener('unhandledrejection', onReject);
    const standDown = () => {
        state = 'off';
        early.length = 0;
        return false;
    };
    if (!shouldLog(cfg))
        return standDown();
    try {
        const m = await import('./logger.js');
        const appEvents = cfg.appEvents ?? {};
        const { log, logger } = m.start({
            until: cfg.until,
            early: early.splice(0),
            build: o.build,
            endpoint,
            appEvents,
            secretParams: o.secretParams,
        });
        sink = log;
        state = 'on';
        const prevStop = logger.onStop;
        logger.onStop = () => {
            prevStop?.();
            sink = null;
            state = 'off';
        };
        return true;
    }
    catch {
        return standDown();
    }
}
const errorText = (x) => (x instanceof Error ? `${x.name}: ${x.message}` : String(x));
/**
 * React 19's root error options, logged with their component stack: `createRoot(el, rootErrorHandlers())`.
 *
 * - `onCaughtError`: an error an error boundary caught, logged as `caught: <error>`, then printed with
 *   `console.error` as React's default does, so devtools and e2e checks still see it.
 * - `onUncaughtError`: logged, then reported with `reportError` as React's default does.
 * - `onRecoverableError` (a hydration mismatch, say): logged as `recoverable: <error>`, then reported.
 *
 * Each logs one `error` event: the logger's own `error` and `console.error` capture skip what these logged. A no-op
 * log while the session log is off; the printing and reporting happen either way.
 */
export function rootErrorHandlers(o = {}) {
    const con = o.console ?? console;
    const report = o.report ?? ((e) => (typeof reportError === 'function' ? reportError(e) : con.error(e)));
    const log = (label, error, info) => {
        const stack = error instanceof Error && error.stack ? error.stack : '';
        const components = info?.componentStack?.trim();
        const st = [stack, components ? `Component stack:\n${components}` : ''].filter(Boolean).join('\n');
        slog('error', { msg: `${label}${errorText(error)}`.slice(0, TRUNC.msg), ...(st ? { st: st.slice(0, TRUNC.stack) } : {}) });
        if (typeof error === 'object' && error !== null)
            reported.add(error);
    };
    return {
        onCaughtError(error, info) {
            log('caught: ', error, info);
            con.error(error);
        },
        onUncaughtError(error, info) {
            log('', error, info);
            report(error);
        },
        onRecoverableError(error, info) {
            log('recoverable: ', error, info);
            report(error);
        },
    };
}
/** Forget the boot (tests): back to idle, nothing held. */
export function resetSessionLog() {
    sink = null;
    state = 'idle';
    early.length = 0;
}
