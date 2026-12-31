/**
 * First-party session cookies: `<b64u(claims)>.<b64u(HMAC-SHA256)>`.
 *
 * The claim shape `{v,sub,exp}` is deliberately standardized across consumers
 * (the cookie *name* is not) so a shared codec can read any app's session; see
 * specs/overview.md's "standardize the claim shape" question.
 *
 * `sub` is `e:<email>` for an SSO identity or `g:<grant_id>` for a share link.
 * Grant-backed subs carry no authority of their own: every request re-joins the
 * grant row, so revocation is instant (see `authenticate`). An email sign-in's
 * session can name its row the same way (`src`).
 */
import { b64uDecodeBytes, b64uDecodeString, b64uEncode } from './base64.js';
export const DEFAULT_COOKIE_NAME = 'oa_auth';
export const DEFAULT_SESSION_TTL_S = 30 * 24 * 3600;
const enc = new TextEncoder();
export const emailSub = (email) => `e:${email}`;
export const grantSub = (id) => `g:${id}`;
/** Split a `sub` into its kind and value, or null if it is not a shape we mint. */
export function parseSub(sub) {
    if (sub.startsWith('e:'))
        return { kind: 'email', value: sub.slice(2) };
    if (sub.startsWith('g:'))
        return { kind: 'grant', value: sub.slice(2) };
    return null;
}
async function hmacKey(secret, usages) {
    return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, usages);
}
export async function signSession(sub, secret, nowMs, ttlS = DEFAULT_SESSION_TTL_S, { src } = {}) {
    const nowS = Math.floor(nowMs / 1000);
    const claims = { v: 1, sub, iat: nowS, exp: nowS + ttlS, ...(src === undefined ? {} : { src }) };
    const body = b64uEncode(enc.encode(JSON.stringify(claims)));
    const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret, ['sign']), enc.encode(body));
    return `${body}.${b64uEncode(sig)}`;
}
/**
 * Returns the verified claims (`sub`, `iat`, `exp`, and `src` when present), or null if the value is
 * malformed, forged, or expired. `iat` defaults to `0` for cookies minted
 * before the field existed, so an epoch check treats an un-datable session as
 * the oldest possible. Most callers only want `sub` and use `verifySession`.
 */
export async function verifySessionClaims(value, secret, nowMs) {
    const result = await inspectSessionClaims(value, secret, nowMs);
    return result.ok ? result.claims : null;
}
/** Signature-checked diagnostics: never trust an unverified payload's expiry. */
export async function inspectSessionClaims(value, secret, nowMs) {
    const invalid = { ok: false, reason: 'invalid' };
    const i = value.indexOf('.');
    if (i < 0)
        return invalid;
    const body = value.slice(0, i);
    let sig;
    let claims;
    try {
        sig = b64uDecodeBytes(value.slice(i + 1));
    }
    catch {
        return invalid;
    }
    // Verify before parsing: an unauthenticated payload never reaches JSON.parse.
    if (!(await crypto.subtle.verify('HMAC', await hmacKey(secret, ['verify']), sig, enc.encode(body))))
        return invalid;
    try {
        claims = JSON.parse(b64uDecodeString(body));
    }
    catch {
        return invalid;
    }
    const { v, sub, iat, exp, src } = (claims ?? {});
    if (v !== 1 || typeof sub !== 'string' || typeof exp !== 'number' || !Number.isFinite(exp))
        return invalid;
    if (src !== undefined && typeof src !== 'string')
        return invalid;
    // `<=` so expiry is judged identically everywhere: grants (`expiresAt > nowS`),
    // id_tokens, and sessions all treat "exactly at exp" as expired.
    if (exp * 1000 <= nowMs)
        return { ok: false, reason: 'expired' };
    return { ok: true, claims: { sub, iat: typeof iat === 'number' ? iat : 0, exp, ...(src === undefined ? {} : { src }) } };
}
/** Returns the `sub` claim, or null if the value is malformed, forged, or expired. */
export async function verifySession(value, secret, nowMs) {
    return (await verifySessionClaims(value, secret, nowMs))?.sub ?? null;
}
/** A name that already carries a cookie prefix, used as is. Browsers match prefixes case-insensitively. */
const PREFIXED = /^__(host|secure)-/i;
const HOST_PREFIXED = /^__host-/i;
/**
 * A cookie's name as the browser holds it: `__Host-<name>` when the cookie is `Secure` (https), else `name`. A browser
 * takes a `__Host-` cookie only from the host itself (`Secure`, `Path=/`, no `Domain`), so a sibling subdomain can't
 * plant one this app would read ("cookie tossing": a session of its own, a sign-in's nonce, a binder). Plain http (local
 * dev) can't set `Secure`, so the name stays bare there. A name that already starts with `__Host-` or `__Secure-` is
 * used as is. `sessionCookie`, `clearCookie` and `readCookie` all apply this, so callers pass base names.
 */
export function cookieWireName(name, secure) {
    return secure && !PREFIXED.test(name) ? `__Host-${name}` : name;
}
function setCookie(value, opts, maxAge) {
    const { name = DEFAULT_COOKIE_NAME, secure = true, sameSite = 'Lax', hostPrefix = true } = opts;
    const wire = hostPrefix ? cookieWireName(name, secure) : name;
    const path = HOST_PREFIXED.test(wire) ? '/' : (opts.path ?? '/');
    return `${wire}=${value}; HttpOnly;${secure ? ' Secure;' : ''} SameSite=${sameSite}; Path=${path}; Max-Age=${maxAge}`;
}
export function sessionCookie(value, opts = {}) {
    return setCookie(value, opts, opts.ttlS ?? DEFAULT_SESSION_TTL_S);
}
export function clearCookie(opts = {}) {
    return setCookie('', opts, 0);
}
/**
 * The request's cookie `name`: under `__Host-<name>` over https (`cookieWireName`), never the bare name there, which a
 * sibling subdomain could have set. `hostPrefix: false` reads `name` exactly, for a cookie of the app's own.
 */
export function readCookie(req, name, opts = {}) {
    const wire = opts.hostPrefix === false ? name : cookieWireName(name, isSecureRequest(req));
    for (const part of (req.headers.get('Cookie') ?? '').split(';')) {
        const [k, ...v] = part.trim().split('=');
        if (k === wire)
            return v.join('=');
    }
    return null;
}
/** `Secure` breaks cookies on plain-http dev origins, so derive it from the request. */
export const isSecureRequest = (req) => new URL(req.url).protocol === 'https:';
