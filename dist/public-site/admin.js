/**
 * Who may read a public site's telemetry. A site with no sign-in signs its admins in through the org's broker
 * (`login.hccs.dev`, `login.oa.dev`), on its own admin pages only: the rest of the site stays sign-in-free.
 */
import { createGate } from '../core/gate.js';
import { OA_CALLBACK_PATH, OA_START_PATH, oaCallback, oaLoginOptions, oaStart } from '../adapters/oa-login.js';
/** A gate that signs people in only through a provider: no share links, so no grant table to set up. */
const NO_GRANTS = {
    byId: async () => null,
    byTokenHash: async () => null,
    insert: async () => { throw new Error('telemetry admin: share links are not set up here'); },
    redeem: async () => null,
    touch: async () => { },
    revoke: async () => false,
    setDisabled: async () => false,
    update: async () => null,
    rotate: async () => null,
    keptToken: async () => null,
    keepToken: async () => false,
    list: async () => [],
};
const json = (value, status) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
/**
 * Admins signed in through the broker: its start and callback routes, an admin session on this site only, and
 * `requireAdmin` for the telemetry routes and pages. Unconfigured, it refuses everyone (503), its routes 404, and
 * `problems` says what's missing.
 */
export function brokerAdmin(o) {
    const emails = (o.emails ?? []).map(e => e.trim().toLowerCase()).filter(Boolean);
    const startPath = o.startPath ?? OA_START_PATH;
    const callbackPath = o.callbackPath ?? OA_CALLBACK_PATH;
    const unset = (Object.entries({ issuer: o.issuer, 'client id': o.clientId, 'client secret': o.clientSecret, 'session secret': o.secret }))
        .filter(([, v]) => !v?.trim()).map(([k]) => k);
    const problems = [
        ...(unset.length ? [`admin sign-in is off: ${unset.join(', ')} unset`] : []),
        ...(emails.length ? [] : ['admin sign-in is off: no admin emails']),
    ];
    if (problems.length) {
        return {
            problems,
            requireAdmin: async () => json({ error: 'admin sign-in is not configured' }, 503),
            viewer: async () => null,
            async fetch(req) {
                const { pathname } = new URL(req.url);
                return pathname === startPath || pathname === callbackPath ? new Response('Not found', { status: 404 }) : null;
            },
        };
    }
    const gate = createGate({ store: NO_GRANTS, secret: o.secret, adminEmails: emails, cookieName: o.cookieName ?? 'telemetry_admin' });
    const env = { OA_LOGIN_ISSUER: o.issuer, OA_LOGIN_CLIENT_ID: o.clientId, OA_LOGIN_CLIENT_SECRET: o.clientSecret };
    const cfg = (req) => oaLoginOptions(gate, env, req, { startPath, callbackPath, signInPath: o.home, home: o.home });
    const admin = async (req) => {
        const auth = await gate.authenticate(req, Date.now(), { logView: false });
        return auth?.kind === 'sso' && auth.admin ? auth.email : null;
    };
    return {
        async requireAdmin(req) {
            const auth = await gate.authenticate(req, Date.now(), { logView: false });
            if (!auth)
                return json({ error: 'sign in' }, 401);
            if (auth.kind !== 'sso' || !auth.admin)
                return json({ error: 'forbidden' }, 403);
            return { who: auth.email };
        },
        viewer: admin,
        signInUrl: next => `${startPath}?next=${encodeURIComponent(next)}`,
        signOutCookies: async (req) => gate.signOutCookies(req),
        async fetch(req) {
            const { pathname } = new URL(req.url);
            if (pathname === startPath)
                return oaStart(cfg(req), req);
            if (pathname === callbackPath)
                return oaCallback(cfg(req), req);
            return null;
        },
    };
}
