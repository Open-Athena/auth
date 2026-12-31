export declare const DEFAULT_COOKIE_NAME = "oa_auth";
export declare const DEFAULT_SESSION_TTL_S: number;
export interface SessionClaims {
    v: 1;
    sub: string;
    /**
     * Issued-at, epoch seconds. Added so grant rotation can boot sessions minted
     * before a re-key (`gate.rotate({ endSessions: true })`): a session whose
     * `iat` predates the grant's rotation epoch is rejected. Cookies signed
     * before this field existed decode with `iat` absent; `verifySessionClaims`
     * reports those as `iat: 0` (oldest), so an epoch check conservatively boots
     * an un-datable session — the safe reading for a compromise scenario.
     */
    iat: number;
    exp: number;
    /**
     * The email sign-in this session came from (its `pending_auth` id), when the gate keeps them (`emailSignIns`). Like
     * a grant-backed `sub`, it's re-joined on every request, so revoking that sign-in ends the session. Absent on an SSO
     * session, a share link's, and one minted before the field existed.
     */
    src?: string;
}
/** The verified claims, as `verifySessionClaims` returns them: `iat` always present, `src` when the session has one. */
export interface VerifiedClaims {
    sub: string;
    iat: number;
    exp: number;
    src?: string;
}
export declare const emailSub: (email: string) => string;
export declare const grantSub: (id: string) => string;
/** Split a `sub` into its kind and value, or null if it is not a shape we mint. */
export declare function parseSub(sub: string): {
    kind: 'email' | 'grant';
    value: string;
} | null;
export declare function signSession(sub: string, secret: string, nowMs: number, ttlS?: number, { src }?: {
    src?: string;
}): Promise<string>;
/**
 * Returns the verified claims (`sub`, `iat`, `exp`, and `src` when present), or null if the value is
 * malformed, forged, or expired. `iat` defaults to `0` for cookies minted
 * before the field existed, so an epoch check treats an un-datable session as
 * the oldest possible. Most callers only want `sub` and use `verifySession`.
 */
export declare function verifySessionClaims(value: string, secret: string, nowMs: number): Promise<VerifiedClaims | null>;
/** Signature-checked diagnostics: never trust an unverified payload's expiry. */
export declare function inspectSessionClaims(value: string, secret: string, nowMs: number): Promise<{
    ok: true;
    claims: VerifiedClaims;
} | {
    ok: false;
    reason: 'expired' | 'invalid';
}>;
/** Returns the `sub` claim, or null if the value is malformed, forged, or expired. */
export declare function verifySession(value: string, secret: string, nowMs: number): Promise<string | null>;
/**
 * A cookie's name as the browser holds it: `__Host-<name>` when the cookie is `Secure` (https), else `name`. A browser
 * takes a `__Host-` cookie only from the host itself (`Secure`, `Path=/`, no `Domain`), so a sibling subdomain can't
 * plant one this app would read ("cookie tossing": a session of its own, a sign-in's nonce, a binder). Plain http (local
 * dev) can't set `Secure`, so the name stays bare there. A name that already starts with `__Host-` or `__Secure-` is
 * used as is. `sessionCookie`, `clearCookie` and `readCookie` all apply this, so callers pass base names.
 */
export declare function cookieWireName(name: string, secure: boolean): string;
export interface CookieOpts {
    /** The base name (see `cookieWireName`). */
    name?: string;
    ttlS?: number;
    /** Defaults to true; pass the request's protocol so http://localhost still works. */
    secure?: boolean;
    sameSite?: 'Lax' | 'Strict' | 'None';
    /** For a bare name (plain http, or `hostPrefix: false`): a `__Host-` cookie is always `Path=/`, as the prefix requires. */
    path?: string;
    /** `false`: `name` exactly as given, for a cookie of the app's own (default true: `cookieWireName`). */
    hostPrefix?: boolean;
}
export declare function sessionCookie(value: string, opts?: CookieOpts): string;
export declare function clearCookie(opts?: CookieOpts): string;
/**
 * The request's cookie `name`: under `__Host-<name>` over https (`cookieWireName`), never the bare name there, which a
 * sibling subdomain could have set. `hostPrefix: false` reads `name` exactly, for a cookie of the app's own.
 */
export declare function readCookie(req: Request, name: string, opts?: {
    hostPrefix?: boolean;
}): string | null;
/** `Secure` breaks cookies on plain-http dev origins, so derive it from the request. */
export declare const isSecureRequest: (req: Request) => boolean;
