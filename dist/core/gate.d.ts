import { type AuditSink } from './audit.js';
import { type AssetStore } from './assets.js';
import { type AvatarRef, type AvatarRefKind } from './avatar.js';
import { type PreviewBot } from './bots.js';
import type { Whoami } from './http.js';
import type { SessionLossReason } from './denial.js';
import { type Profile } from './profile.js';
import { type EmailPolicy } from './policy.js';
import { type AccessRequest, type Notify, type RateLimit } from './requests.js';
import type { GrantListOpts, GrantStore, PendingAuthStore, ProfileStore, RequestListOpts, RequestStore } from './store.js';
import { type DecisionLinkOptions, type DecisionView } from './decisions.js';
import { ALL_SCOPES, type Auth, type Grant, type GrantPatch, type NewGrant, type Subject } from './types.js';
import { type RetainedOptions } from './retained.js';
import type { EmailProof } from './retained-store.js';
export interface GateOptions {
    store: GrantStore;
    /** HMAC key for session cookies and IP hashing. */
    secret: string;
    /**
     * Keep each new link's key, sealed, so staff can copy it again (a mint's `keepToken` overrides). Default false: a
     * key is shown once. Kept keys are sealed under a key derived from `tokenSecret`.
     */
    keepTokens?: boolean;
    /**
     * What a link-preview bot (Slack, Gmail, iMessage…; see `previewBot`) is shown for a share link, instead of
     * redeeming it: a title, description and image for its card. Null, or no hook: the site's host only, since a preview
     * can land somewhere the recipient didn't choose.
     */
    linkPreview?: (req: Request, grant: Grant) => LinkPreview | null | Promise<LinkPreview | null>;
    /** Which user-agents are preview bots. Default `PREVIEW_BOTS`; spread it to add your own. */
    previewBots?: readonly PreviewBot[];
    /**
     * A browser already signed in by email (staff, say, clicking a link drafted for someone else) keeps that session
     * when it opens a share link: nothing is redeemed, and a `staff-click` row is logged. Default true. False, or
     * `?as=recipient` on the link, redeems as before (for staff testing links as their recipients). With `retained`,
     * the link is held as an account to switch to instead (see `RetainedOptions`).
     */
    staffKeepSession?: boolean;
    /**
     * The share-link query parameter. Default `key`. A list accepts each (the first present wins) and names the first
     * as the one new links use, so an app can shorten its links (`['k', 'key']`) without breaking ones already sent.
     * All of them are stripped from the URL `handleKeyParam` redirects to.
     */
    keyParam?: string | readonly string[];
    /**
     * Seals kept link keys. Default `secret`: whoever holds that can already sign a session for any link, so a
     * separate secret adds little; pass one to rotate them apart. Changing it makes kept keys unreadable (they read as
     * not kept until kept again or rotated).
     */
    tokenSecret?: string;
    /** Which SSO identities are allowed, and what scopes they get. Default: admins only. */
    policy?: EmailPolicy;
    /** Always allowed, always `*`. Checked ahead of `policy`. */
    adminEmails?: readonly string[];
    /**
     * The scope that makes a signed-in address an admin: `Auth.admin`, and `admin` in `/whoami`. Default `admin`;
     * `adminEmails` hold `*`, which satisfies it. `authRoutes` requires the same scope for its admin routes unless
     * given its own. A share link's `admin` is always false, even for a link minted with this scope (which those
     * routes do accept).
     */
    adminScope?: string;
    cookieName?: string;
    sessionTtlS?: number;
    audit?: AuditSink;
    /** Skip redundant `last_used_at` writes within this window. Default 60s. */
    touchIntervalS?: number;
    /**
     * Log a `view` event per authenticated request (deduped per session/path/hour).
     * Off by default: the privacy-forward default, to be turned on alongside the
     * "access is logged" disclosure copy rather than silently.
     */
    logViews?: boolean;
    /**
     * Drop `view` rows from self-identified automation. Default true. Only views
     * are filtered — an auth-lifecycle event from a bot is exactly the thing you
     * want to see in the log.
     */
    filterBots?: boolean;
    /** Enables the request-access flow. Without it, `requestAccess` throws. */
    requests?: RequestStore;
    /** Where approvals and notifications go. Default: nowhere. */
    notify?: Notify;
    rateLimit?: RateLimit;
    /**
     * Enables approve/deny links in the `access-requested` notification, so an
     * admin can decide from their mail client. Absent = feature off.
     */
    decisionLinks?: DecisionLinkOptions;
    /** Shape of the grant minted when a request is approved. */
    approvalGrant?: {
        scopes?: string[];
        expiresInS?: number | null;
        maxRedeems?: number | null;
        sessionTtlS?: number | null;
    };
    /**
     * Self-set profiles (name + avatar). Without it, `getProfile`/`putProfile`
     * report unconfigured and every SSO `subject` is null (initials, as today).
     */
    profiles?: ProfileStore;
    /**
     * Where copied avatar bytes live, out of the row. Without it, avatars inline
     * as `data:` URIs capped at `MAX_INLINE_AVATAR_BYTES`. Either way the bytes
     * are a copy: `authRoutes` serves an `asset://` avatar from its own origin
     * (`GET <basePath>/avatar/:id`).
     */
    assets?: AssetStore;
    /**
     * Let a share-link (grant) session edit its own profile. Default false: a
     * link's face is the admin's anti-forwarding signal, and a *forwarded* link
     * rewriting whose identity it shows is exactly the hazard to avoid. Even when
     * true, only an email-bound grant qualifies — an anonymous link has no
     * principal to key a profile by.
     */
    allowGrantSelfEdit?: boolean;
    /**
     * Reject a profile edit within this many seconds of the last one — a durable,
     * per-principal throttle (the row's `updatedAt`), no counter store needed.
     * Default 0 (off).
     */
    profileMinEditIntervalS?: number;
    /**
     * Byte cap for a copied avatar when an `AssetStore` is bound (larger faces
     * live out of the row). Default 256 KB. Without an asset store every avatar
     * is inlined, capped at `MAX_INLINE_AVATAR_BYTES`.
     */
    avatarMaxBytes?: number;
    /**
     * Abort an avatar fetch after this many ms, so a slow third-party host can't
     * stall sign-in (the Google `picture` seed degrades to name-only) or a mint.
     * Default 5000; 0 disables.
     */
    avatarFetchTimeoutMs?: number;
    /** Injectable fetch for server-side avatar copying. Default global. */
    fetch?: typeof globalThis.fetch;
    /**
     * Opt in to retained logins: a browser keeps several logins (email sign-ins
     * and share links) and switches between them; requests act as the active
     * one. Off by default: without it nothing here reads or writes the
     * `retained_*` tables (migrations 0003 and 0004). See `RetainedOptions`.
     */
    retained?: RetainedOptions;
    /**
     * The email sign-ins (`d1PendingAuthStore`, the store `emailCodeAuth` uses, which then needn't be given it again). With
     * it, an email sign-in works like a share link: the session its link or code mints names its row (`src`), and is
     * re-joined to it on every request, so `revokeSignIn` (or the person signing out) ends that session, and only that
     * one. A session naming a row is refused by a gate without this, or once the row is gone: keep rows at least as long
     * as sessions last. Needs `migrations/0010_pending_auth_revoked.sql`. In retained mode a login names its sign-in
     * the same way (`retained_sessions.src`, `migrations/0011_retained_sessions_src.sql`), and signing out of it, or
     * removing it from the browser, revokes the sign-in.
     */
    emailSignIns?: PendingAuthStore;
}
export type RedeemFailure = 'bad-token' | 'revoked' | 'disabled' | 'expired' | 'exhausted';
export interface AuthenticationResult {
    auth: Auth | null;
    reason: SessionLossReason | null;
    credential: 'cookie' | 'token' | 'none';
    /**
     * When the session behind `auth` was minted (epoch s): its sign-in time, for
     * an identity provider's `auth_time`. Null for a token (no session) or a
     * failure; 0 for a cookie minted before sessions carried `iat`.
     */
    issuedAt: number | null;
    /** The email sign-in the session came from (its `src`), when the gate keeps them (`emailSignIns`); else null. */
    signInId: string | null;
}
export type RequestAccessResult = 
/** Policy matched: a grant was minted and handed to `notify` immediately. */
{
    status: 'auto';
    request: AccessRequest;
    grant: Grant;
    token: string;
}
/** Waiting on an admin. Also returned for a re-submit, with the original row. */
 | {
    status: 'pending';
    request: AccessRequest;
} | {
    status: 'invalid';
} | {
    status: 'rate-limited';
};
export type RedeemResult = {
    ok: true;
    grant: Grant;
    /** Who the browser is now: the link's holder, or (retained mode, link held for later) the login that stayed active. */
    auth: Auth;
    cookie: string;
    /** Every `Set-Cookie` to send (retained mode may also clear a single-session cookie). */
    cookies: string[];
    /** Retained mode: the link was held as an account to switch to (`AccountsResponse.incoming`), not signed into. */
    incoming?: string;
    /** Retained mode: the browser's selection context after this exchange. */
    selection?: string;
} | {
    ok: false;
    reason: RedeemFailure;
}
/**
 * A link-preview bot, not a person: nothing was redeemed (no session, no count, the key still works for the
 * human's click), and a `preview` row was logged. Send `response`: a small page with the link's card.
 */
 | {
    ok: false;
    reason: 'preview';
    bot: string;
    response: Response;
}
/** A browser signed in by email opened the link (`staffKeepSession`): it stays who it was. `response` drops the key. */
 | {
    ok: false;
    reason: 'staff';
    email: string;
    response: Response;
}
/** `?key=-` (`CLEAR_KEY`): the browser's link session ended (an email sign-in stays). `response` drops the key. */
 | {
    ok: false;
    reason: 'cleared';
    response: Response;
    cookies: string[];
};
export { CLEAR_KEY } from './http.js';
/** A share link's card for link-preview bots (`GateOptions.linkPreview`). */
export interface LinkPreview {
    title: string;
    description?: string;
    /** An absolute https image URL. */
    image?: string;
}
/** A minimal page carrying a link's Open Graph / Twitter card, marked `noindex`. */
export declare function linkPreviewPage(preview: LinkPreview): Response;
export interface MintResult {
    grant: Grant;
    /** The raw token. Returned exactly once — only its hash is stored. */
    token: string;
}
/**
 * How a caller supplies an avatar to `putProfile`. Every source is copied
 * server-side (`copyAvatar`) — a live remote URL is never persisted. `null` clears the avatar; `undefined` leaves it unchanged.
 */
/**
 * What an admin may change on a minted link: `GrantPatch`'s terms, plus the
 * holder's name and face. The holder's `subject` is never taken as given, so
 * an avatar can't skip the copy.
 */
export interface GrantEdit extends Omit<GrantPatch, 'subject'> {
    /** The holder's display name (`subject.name`); null or blank clears it. */
    subjectName?: string | null;
    /** The holder's face: anything `copyAvatar` takes, copied before it's stored; null clears it. */
    avatar?: string | null;
}
/** A service link is a job's, never a person's, so it can't also be bound to an email. */
export declare class ServiceGrantEmailError extends Error {
    constructor();
}
export type AvatarInput = {
    upload: Uint8Array;
}
/** Anything `parseAvatarRef` takes: a profile URL, handle, image URL, or `data:` URI. */
 | {
    ref: string;
} | {
    gravatar: true;
} | null | undefined;
export interface ProfileInput {
    name?: string | null;
    avatar?: AvatarInput;
}
export type PutProfileResult = {
    ok: true;
    profile: Profile;
}
/** No profile store bound. */
 | {
    ok: false;
    reason: 'unconfigured';
}
/** A bare/grant session that may not self-edit. */
 | {
    ok: false;
    reason: 'forbidden';
}
/** Edited again within `profileMinEditIntervalS`. */
 | {
    ok: false;
    reason: 'rate-limited';
}
/** The supplied avatar bytes/url/handle were not an acceptable image. */
 | {
    ok: false;
    reason: 'invalid-avatar';
    detail: string;
};
/**
 * Two different questions, deliberately separated.
 *
 * `canRedeem` — may this link mint a *new* session? Blocked by revoke, by
 * disable, and by expiry. (Redemption caps are checked in SQL, at redeem time,
 * so two concurrent opens can't both pass a `maxRedeems: 1` check.)
 *
 * `sessionValid` — may a session already minted from this link keep working?
 * Blocked by revoke always, and by expiry only when the link says so. Disabling
 * never touches it: "stop handing this out" is not "throw everyone out".
 */
export declare function canRedeem(grant: Grant, nowS: number): boolean;
export declare function sessionValid(grant: Grant, nowS: number): boolean;
/**
 * @deprecated Ambiguous now that redemption and session validity can differ —
 * it answers the `canRedeem` question. Kept so an adopter's import doesn't
 * break mid-upgrade.
 */
export declare const isActive: typeof canRedeem;
export declare function createGate(opts: GateOptions): {
    authenticate: (req: Request, nowMs?: number, options?: {
        logView?: boolean;
    }) => Promise<Auth | null>;
    authenticateResult: (req: Request, nowMs?: number, { logView: shouldLogView }?: {
        logView?: boolean;
    }) => Promise<AuthenticationResult>;
    unauthenticated: (req: Request, result?: AuthenticationResult) => Promise<Response>;
    redeem: (token: string, req: Request, nowMs?: number) => Promise<RedeemResult>;
    signIn: (email: string, req: Request, nowMs?: number, proof?: EmailProof) => Promise<{
        auth: Auth;
        cookie: string;
        cookies: string[];
    } | null>;
    admits: (email: string) => Promise<string[] | null>;
    signOut: (req: Request, auth?: Auth | null, nowMs?: number) => Promise<string>;
    signOutCookies: (req: Request, auth?: Auth | null, nowMs?: number) => Promise<string[]>;
    expireCookie: (req: Request) => string;
    /** Retained-login operations (accounts, switching, sign-out-all, `checkMutation`), or null when off. */
    retained: {
        handleCookie: string;
        clearHandle: (req: Request) => string;
        authenticate(req: Request, nowMs: number, logView: boolean): Promise<"absent" | {
            auth: Auth | null;
            reason: SessionLossReason | null;
            issuedAt: number | null;
            signInId: string | null;
        }>;
        selection(req: Request, nowMs: number): Promise<string | null>;
        signIn(req: Request, email: string, nowMs: number, proof?: EmailProof): Promise<string[]>;
        incoming(req: Request, grant: Grant, tokenHash: string, nowMs: number): Promise<{
            ok: true;
            switched: true;
            minted: boolean;
            cookies: string[];
            selection: string;
        } | {
            ok: true;
            switched: false;
            active: Auth;
            pendingId: string | null;
            cookies: string[];
            selection: string;
        } | {
            ok: false;
            cookies: string[];
        }>;
        accounts(req: Request, nowMs: number): Promise<import("./http.js").AccountsResponse | null>;
        select(req: Request, sessionId: string | null, nowMs: number): Promise<import("./http.js").AccountsResponse | null>;
        remove(req: Request, sessionId: string, nowMs: number): Promise<import("./http.js").AccountsResponse | null>;
        acceptIncoming(req: Request, pendingId: string, nowMs: number): Promise<import("./http.js").AccountsResponse | null>;
        signOut(req: Request, nowMs: number): Promise<string[]>;
        clearLinks(req: Request, nowMs: number): Promise<string[]>;
        signOutAll(req: Request, nowMs: number): Promise<string[]>;
        checkMutation(req: Request, nowMs: number): Promise<Response | null>;
    } | null;
    mint: (draft: NewGrant, nowMs?: number) => Promise<MintResult>;
    revoke: (id: string, nowMs?: number) => Promise<boolean>;
    revokeSignIn: (id: string, nowMs?: number) => Promise<boolean>;
    consumeRef: (req: Request, signInId: string, nowMs?: number) => Promise<{
        ref: string;
    } | null>;
    /** The email sign-ins (`emailSignIns`), or undefined when the gate doesn't keep them. */
    emailSignIns: PendingAuthStore | undefined;
    rotate: (id: string, { endSessions, keepToken }?: {
        endSessions?: boolean;
        keepToken?: boolean;
    }, nowMs?: number) => Promise<MintResult | null>;
    revealToken: (id: string, actor?: string | null, nowMs?: number) => Promise<string | null>;
    keepToken: (id: string, token: string | null, actor?: string | null, nowMs?: number) => Promise<boolean>;
    /** The share-link parameter new links use (the first `keyParam`). */
    keyParam: string;
    /** Every share-link parameter accepted, new links' first. */
    keyParams: readonly string[];
    /** The share-link key this URL presents (under any accepted `keyParam`), or null. */
    presentedKey: (url: URL) => string | null;
    /** What a preview bot is shown for this link (`linkPreview`, or the host). */
    previewResponse: (req: Request, grant: Grant) => Promise<Response>;
    /** The link-preview agents this gate recognizes (`previewBots`). */
    previewBots: readonly PreviewBot[];
    /**
     * Log that a link previewer or mail scanner (`bot`: which) fetched a sign-in link for `email`, and nothing was
     * signed in: a `preview` event, like a share link's.
     */
    logPreview(req: Request, email: string, bot: string, nowMs?: number): Promise<void>;
    /**
     * The whole `?key=` step for a page request: null without a key (or when it's refused: show your own "this link
     * isn't active"); otherwise the response to send (the redirect that drops the key and sets the session, the
     * preview card, staff kept as themselves, or a cleared link session).
     */
    handleKeyParam(req: Request, nowMs?: number): Promise<Response | null>;
    disable: (id: string, nowMs?: number) => Promise<boolean>;
    enable: (id: string, nowMs?: number) => Promise<boolean>;
    update: (id: string, edit: GrantEdit, nowMs?: number, alsoLogged?: string[]) => Promise<Grant | null>;
    logView: (req: Request, auth: Auth, nowS?: number, path?: string) => Promise<void>;
    whoami: (auth: Auth) => Whoami;
    getProfile: (auth: Auth) => Promise<Profile | null>;
    /** An address's name and face from its profile, or null: what an identity provider puts in `name`/`picture`. */
    subjectFor: (email: string) => Promise<Subject | null>;
    putProfile: (auth: Auth, input: ProfileInput, nowMs?: number) => Promise<PutProfileResult>;
    seedProfileFromClaims: (email: string, claims: {
        name?: string;
        given_name?: string;
        family_name?: string;
        picture?: string;
        oa_slack_emoji?: unknown;
    }, nowMs?: number) => Promise<Subject | null>;
    setSlackEmoji: (email: string, emoji: string | null) => Promise<void>;
    copyAvatar: (source: AvatarRef | string) => Promise<{
        value: string;
        src: AvatarRefKind;
    } | null>;
    fetchAvatar: (ref: AvatarRef, { maxBytes, allowSvg }?: {
        maxBytes?: number;
        allowSvg?: boolean;
    }) => Promise<import("./avatar.js").ValidatedImage | null>;
    /** The bytes behind an `asset://` avatar, for serving; null without an asset store. */
    getAsset: (id: string) => Promise<import("./assets.js").StoredAsset | null>;
    isAdmin: (email: string) => boolean;
    adminScope: string;
    cookieName: string;
    /**
     * The HMAC key, for adapters that need to sign something alongside a
     * session — the OIDC adapter's `state`, say. Not a widening of exposure:
     * anyone holding this object can already `signIn` as any address.
     */
    secret: string;
    requestAccess: (input: {
        email: string;
        name?: string | null;
        note?: string | null;
        subject?: Subject | null;
    }, req: Request, nowMs?: number) => Promise<RequestAccessResult>;
    approveRequest: (id: string, approvedBy: string, override?: {
        scopes?: string[];
    }, nowMs?: number) => Promise<{
        request: AccessRequest;
        grant: Grant;
        token: string;
    } | null>;
    denyRequest: (id: string, deniedBy: string, nowMs?: number) => Promise<AccessRequest | null>;
    decide: (token: string, o?: {
        commit?: boolean;
        actor?: string | null;
        nowMs?: number;
    }) => Promise<DecisionView>;
    list: (o?: GrantListOpts) => Promise<Grant[]>;
    byId: (id: string) => Promise<Grant | null>;
    listRequests: (o?: RequestListOpts) => Promise<AccessRequest[]>;
};
export type Gate = ReturnType<typeof createGate>;
export { ALL_SCOPES };
