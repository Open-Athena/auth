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
import { type Kind, type SessionLogConfig } from '../../core/session-log-shape.js';
export type * from '../../core/session-log-shape.js';
type Fields = Record<string, unknown>;
/** Record an event (a no-op while off; held briefly while the boot decides). */
export declare function slog(k: Kind, f?: Fields): void;
export interface BootOptions {
    /** The app's build id (a git SHA, say), recorded on every batch. */
    build: string;
    /** Default `/api/session-log`. */
    endpoint?: string;
    /** More URL params to mask, besides the built-in secret ones. */
    secretParams?: readonly string[];
}
/** Whether a config answer means "log this tab now". */
export declare const shouldLog: (cfg: Partial<SessionLogConfig> | null, now?: number) => cfg is SessionLogConfig & {
    until: number;
};
/**
 * Decide, then start or stand down. Never throws and never delays the app:
 * call it without awaiting, once, at startup. Resolves to whether it started.
 */
export declare function bootSessionLog(o: BootOptions): Promise<boolean>;
/** What React passes a root's error options (`componentStack`), and anything else it adds. */
export interface RootErrorInfo {
    componentStack?: string | null;
}
export interface RootErrorOptions {
    /** Where a caught error is still printed, as React's default does (default `console`). */
    console?: Pick<Console, 'error'>;
    /** How an uncaught or recoverable error is still reported, as React's default does (default `reportError`). */
    report?: (error: unknown) => void;
}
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
export declare function rootErrorHandlers(o?: RootErrorOptions): {
    onCaughtError(error: unknown, info?: RootErrorInfo): void;
    onUncaughtError(error: unknown, info?: RootErrorInfo): void;
    onRecoverableError(error: unknown, info?: RootErrorInfo): void;
};
/** Forget the boot (tests): back to idle, nothing held. */
export declare function resetSessionLog(): void;
