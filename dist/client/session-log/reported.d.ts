/**
 * Errors already logged with more context (a React root's component stack, `rootErrorHandlers`): the logger's own
 * window `error` and `console.error` capture skip them, so one failure is one event. Shared by the boot shim and the
 * logger chunk.
 */
export declare const reported: WeakSet<object>;
export declare const wasReported: (x: unknown) => boolean;
