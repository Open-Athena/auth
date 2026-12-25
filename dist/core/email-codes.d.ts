import type { Gate } from './gate.js';
import type { SendEmail } from './email.js';
import type { PendingAuthStore } from './store.js';
/** A row in `pending_auth`. Times are epoch seconds. */
export interface PendingAuth {
    id: string;
    email: string;
    tokenHash: string;
    codeHash: string;
    createdAt: number;
    expiresAt: number;
    consumedAt: number | null;
    attempts: number;
    /** HMAC of the client IP the send came from, or null when no IP was present. */
    ipHash: string | null;
    /** Hash of the binder cookie `start` gave the browser that asked: a link opened there signs in at once. */
    binderHash?: string | null;
    /** When the sign-in was revoked (`gate.revokeSignIn`, or signing out): its session ends, and an unused link is spent. */
    revokedAt?: number | null;
    /** The app's key to what it staged for this sign-in to finish (`start`'s `ref`), handed back once by `gate.consumeRef`. */
    ref?: string | null;
    /** Where the link lands (`start`'s `next`), ahead of the link's own `next`. */
    next?: string | null;
    /** When the ref was handed to the app, or voided because the sign-in finished in another browser. */
    refSpentAt?: number | null;
}
export interface EmailCodeOptions {
    gate: Gate;
    /** The pending sign-ins. Default the gate's `emailSignIns`; one of them is required. */
    store?: PendingAuthStore;
    /** Delivery. Reuse an adapter (`resendEmail`) or any `SendEmail`. */
    send: SendEmail;
    /** `Name <addr@domain>`; the domain must be one the provider has verified. */
    from: string;
    /** Builds the magic-link URL from the raw token. The app owns its URL space. */
    linkFor: (token: string) => string;
    /** Shown in the subject and body. Default `this site`. */
    appName?: string;
    /** How long a link/code is valid. Default 900s (15 min). */
    ttlS?: number;
    /** Wrong-code guesses allowed before the row is spent. Default 5. */
    maxAttempts?: number;
    /**
     * Cap sends within `windowS`, per address and per source IP. The per-IP cap
     * (default 10) is looser than per-email (default 3) so a shared NAT doesn't
     * lock out colleagues, while still blunting one IP fanning out across many
     * allowed addresses. The client IP is read from `CF-Connecting-IP` /
     * `X-Forwarded-For`; absent it (local, tests), only the per-email cap applies.
     */
    rateLimit?: {
        windowS?: number;
        maxPerEmail?: number;
        maxPerIp?: number;
    };
    /** Where a successful link lands. Only same-origin paths; default `/`. */
    defaultNext?: string;
    /**
     * Networks (`cf.asOrganization`) whose requests never sign in by link. Default `MAIL_SCANNER_NETWORKS`. (User-agents
     * come from the gate's `previewBots`.)
     */
    scannerNetworks?: readonly RegExp[];
    /**
     * Where the pages `verifyLink` shows send a new-link request and a code: `start` and `code`, relative to the link
     * (their siblings, as the reference mount has them) unless given.
     */
    endpoints?: {
        start?: string;
        code?: string;
    };
    nowMs?: () => number;
}
/** The longest `ref` `start` takes, in UTF-8 bytes. */
export declare const MAX_REF_BYTES = 256;
export declare function emailCodeAuth(opts: EmailCodeOptions): {
    start: ({ request, waitUntil, }: {
        request: Request;
        waitUntil?: (p: Promise<unknown>) => void;
    }) => Promise<Response>;
    verifyLink: ({ request }: {
        request: Request;
    }) => Promise<Response>;
    verifyCode: ({ request }: {
        request: Request;
    }) => Promise<Response>;
    poll: ({ request }: {
        request: Request;
    }) => Promise<Response>;
};
