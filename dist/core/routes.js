/**
 * A mountable `/api/auth/*` surface, so a consumer wires the gate up instead of
 * re-deriving watchy's `auth.ts` by hand. Returns `null` for paths it doesn't
 * own, so an app can fall through to its own router.
 *
 * Everything here is presentation-free JSON: the wall, the admin table and the
 * copy around them are per-app and get vendored, per share-links §6.
 */
import { renderDecisionPage } from './decision-page.js';
import { ServiceGrantEmailError } from './gate.js';
import { assetId } from './assets.js';
import { InvalidImageError, MAX_PREVIEW_AVATAR_BYTES, bytesToDataUri, parseAvatarRef } from './avatar.js';
import { cleanSubject, isEmailish } from './requests.js';
import { hashToken } from './tokens.js';
import { hasScope } from './types.js';
import { safeNext } from './next.js';
import { RetainedLoginError, selectionConflict } from './retained.js';
/**
 * Every response here is identity-shaped — who you are, which links are yours,
 * who asked for access — so none of it may be stored by anything between the
 * worker and the browser. Nothing caches these today (CF reports `DYNAMIC`),
 * but an identity endpoint a proxy *could* hand to the wrong person is a bad
 * thing to leave to heuristics when the fix is one header.
 */
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data, null, 2) + '\n', {
    status,
    headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...headers,
    },
});
async function body(req) {
    return (await req.json().catch(() => ({})));
}
/**
 * The decision page posts a real `<form>`, so this endpoint has to read
 * `application/x-www-form-urlencoded` as well as JSON — a mail client is not
 * going to send `fetch` with a JSON body.
 */
async function formOrJson(req) {
    const ct = req.headers.get('content-type') ?? '';
    if (ct.includes('json'))
        return (await req.json().catch(() => ({})));
    const form = await req.formData().catch(() => null);
    if (!form)
        return {};
    return Object.fromEntries([...form.entries()].map(([k, v]) => [k, String(v)]));
}
const defaultCreator = (auth) => (auth.kind === 'sso' ? auth.email : `g:${auth.grant.id}`);
/**
 * Parse a `PUT /profile` body into a `ProfileInput`. JSON for name + a
 * ref (see `parseAvatarRef`)/gravatar/clear avatar; multipart when the avatar is an uploaded
 * file (raw bytes don't ride JSON cleanly). A key that's *absent* leaves that
 * field unchanged; `avatar: null` clears it.
 */
async function readProfileInput(req) {
    const ct = req.headers.get('content-type') ?? '';
    if (ct.includes('multipart/form-data')) {
        const form = await req.formData().catch(() => null);
        if (!form)
            return {};
        const input = {};
        if (form.has('name'))
            input.name = String(form.get('name'));
        const file = form.get('avatar');
        // A file part is a Blob at runtime; workers-types narrows `FormData.get` to
        // `string | null` in this build, so duck-type past it rather than trust it.
        if (file !== null && typeof file !== 'string') {
            input.avatar = { upload: new Uint8Array(await file.arrayBuffer()) };
        }
        else if (form.has('avatarRef'))
            input.avatar = { ref: String(form.get('avatarRef')) };
        else if (form.get('avatarGravatar') === 'true')
            input.avatar = { gravatar: true };
        else if (form.has('avatar'))
            input.avatar = null; // a string `avatar` field is the clear directive
        return input;
    }
    const b = (await req.json().catch(() => null));
    if (!b || typeof b !== 'object')
        return {};
    const input = {};
    if ('name' in b)
        input.name = b.name ?? null;
    if ('avatar' in b)
        input.avatar = normalizeAvatarJson(b.avatar);
    return input;
}
/** Coerce a JSON `avatar` value to an `AvatarInput` (uploads are multipart-only). */
function normalizeAvatarJson(a) {
    if (a === null)
        return null;
    if (!a || typeof a !== 'object')
        return undefined;
    const o = a;
    if (typeof o.ref === 'string')
        return { ref: o.ref };
    if (o.gravatar === true)
        return { gravatar: true };
    return undefined;
}
/**
 * Make sure `email` holds at least `scopes` on the allowlist. An existing row
 * that already covers them is left alone (its source and note included); one
 * that doesn't is widened to the union and becomes `manual`, since a directory
 * sync would otherwise drop the scopes it never granted.
 */
export async function allowForLink(store, email, scopes, { note, addedBy }) {
    const existing = await store.lookup(email);
    if (existing && scopes.every(s => existing.includes(s)))
        return { email, status: 'already' };
    await store.put({
        email,
        scopes: existing ? [...existing, ...scopes.filter(s => !existing.includes(s))] : scopes,
        source: 'manual',
        note,
        addedBy,
        updatedAt: Math.floor(Date.now() / 1000),
    });
    return { email, status: existing ? 'widened' : 'added' };
}
export function authRoutes(gate, opts = {}) {
    const reply = (_route, data, headers = {}) => json(data, 200, headers);
    const { basePath = '/api/auth', adminScope = gate.adminScope, audit, allowlist, sync, creatorOf = defaultCreator, scopeToCreator, honeypotField = 'website', decisionPage, decisionAppName, } = opts;
    return async function handle(req) {
        const url = new URL(req.url);
        if (url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`))
            return null;
        const rest = url.pathname.slice(basePath.length) || '/';
        const method = req.method;
        const seg = rest.split('/').filter(Boolean);
        // Resolve identity once per request; admin routes then re-check the scope.
        // `logView: false` because these endpoints are plumbing, not pages — a view
        // row per `/whoami` poll would bury the routes a visitor actually read.
        const result = await gate.authenticateResult(req, undefined, { logView: false });
        const auth = result.auth;
        const require = async (scope) => {
            if (!auth)
                return gate.unauthenticated(req, result);
            if (!hasScope(auth, scope))
                return json({ error: 'forbidden' }, 403);
            return auth;
        };
        const admin = () => require(adminScope);
        const listFilter = (a) => (scopeToCreator ? { createdBy: scopeToCreator(a) } : {});
        // A stored `asset://<id>` avatar means nothing to a browser; every response
        // that carries one points it at `GET <basePath>/avatar/:id` instead.
        const served = (v) => {
            const id = assetId(v);
            return (id ? `${basePath}/avatar/${id}` : v);
        };
        const present = (o) => o.subject?.avatar ? { ...o, subject: { ...o.subject, avatar: served(o.subject.avatar) } } : o;
        const presentAccounts = (a) => ({
            ...a,
            accounts: a.accounts.map(present),
            incoming: a.incoming.map(present),
        });
        // ---- public -------------------------------------------------------------
        if (rest === '/whoami' && method === 'GET') {
            if (!auth)
                return gate.unauthenticated(req, result);
            const selection = result.credential === 'cookie' ? await gate.retained?.selection(req, Date.now()) : null;
            return reply('whoami', { ...present(gate.whoami(auth)), ...(selection ? { selection } : {}) });
        }
        if (rest === '/exchange' && method === 'POST') {
            const { token } = await body(req);
            if (!token)
                return json({ error: 'token required' }, 400);
            let res;
            try {
                res = await gate.redeem(token, req);
            }
            catch (e) {
                if (e instanceof RetainedLoginError)
                    return json({ error: e.code }, e.status);
                throw e;
            }
            // Handled without a redemption: staff kept as themselves, or `?key=-` ending a link session. Pass on its cookies.
            if (!res.ok && (res.reason === 'staff' || res.reason === 'cleared')) {
                const out = json({ ok: true, [res.reason]: true }, 200);
                for (const c of res.reason === 'cleared' ? res.cookies : [])
                    out.headers.append('set-cookie', c);
                return out;
            }
            if (!res.ok)
                return json({ error: 'invalid link', reason: res.reason }, 401);
            // Retained mode, with another login active: the link is held as an
            // account to switch to (`incoming`), and the response says who stayed.
            const out = json({
                ...present(gate.whoami(res.auth)),
                ...(res.selection ? { selection: res.selection } : {}),
                ...(res.incoming ? { incoming: res.incoming } : {}),
            }, 200);
            for (const c of res.cookies)
                out.headers.append('set-cookie', c);
            return out;
        }
        if (rest === '/logout' && method === 'POST') {
            let cookies;
            try {
                cookies = await gate.signOutCookies(req, auth);
            }
            catch (e) {
                if (e instanceof RetainedLoginError)
                    return selectionConflict();
                throw e;
            }
            const out = reply('logout', { ok: true });
            for (const c of cookies)
                out.headers.append('set-cookie', c);
            return out;
        }
        // Retained logins (a gate with `retained`): the browser's accounts, and
        // switching, removing and accepting an incoming link. Each mutation takes
        // the `X-OA-Selection-Context` the client last saw, and answers a stale
        // one with 409 rather than acting as whoever is selected now.
        if (gate.retained && (rest === '/accounts' || rest.startsWith('/accounts/') || rest === '/logout-all')) {
            const r = gate.retained;
            try {
                if (rest === '/logout-all' && method === 'POST') {
                    const out = reply('logout', { ok: true });
                    for (const c of await r.signOutAll(req, Date.now()))
                        out.headers.append('set-cookie', c);
                    return out;
                }
                if (rest === '/accounts' && method === 'GET') {
                    const a = await r.accounts(req, Date.now());
                    return a ? reply('accounts', presentAccounts(a)) : json({ error: 'no accounts in this browser' }, 404);
                }
                const m = /^\/accounts\/(select|remove|incoming)$/.exec(rest);
                if (m && method === 'POST') {
                    const b = await body(req);
                    const id = typeof b.id === 'string' && b.id ? b.id : null;
                    if (m[1] !== 'select' && !id)
                        return json({ error: 'id required' }, 400);
                    const a = m[1] === 'select'
                        ? await r.select(req, id, Date.now())
                        : m[1] === 'remove'
                            ? await r.remove(req, id, Date.now())
                            : await r.acceptIncoming(req, id, Date.now());
                    return a ? reply('accounts', presentAccounts(a)) : json({ error: 'no such account in this browser' }, 404);
                }
            }
            catch (e) {
                if (e instanceof RetainedLoginError) {
                    return e.code === 'selection_context_conflict' ? selectionConflict() : json({ error: e.code }, e.status);
                }
                throw e;
            }
        }
        /**
         * First-party beacon for client-only signals — SPA route changes above all,
         * which no server request would otherwise reveal. Same store as everything
         * else, so "who viewed what" still joins to `grants` natively; no
         * third-party script, and no cookie banner, since the only cookie involved
         * is the session the visitor already has.
         */
        if (rest === '/track' && method === 'POST') {
            if (!auth)
                return json({ ok: true }); // anonymous beacons are simply dropped
            const { path: raw } = await body(req);
            // A client-supplied path is untrusted input that lands in an admin's
            // table: take same-origin paths only, and cap the length.
            const path = typeof raw === 'string' && raw.length <= 512 ? safeNext(raw, null) : null;
            if (!path)
                return json({ error: 'path must be a same-origin path' }, 400);
            await gate.logView(req, auth, undefined, path);
            return json({ ok: true });
        }
        // The signed-in principal's own profile (name + face). Self only — `GET`
        // never takes an email argument, `PUT` only ever writes the caller's row.
        // No admin scope: editing your own label is not an admin action.
        if (rest === '/profile' && method === 'GET') {
            if (!auth)
                return gate.unauthenticated(req, result);
            const p = await gate.getProfile(auth);
            return json(p ? { name: p.name, avatar: served(p.avatar) } : null);
        }
        if (rest === '/profile' && method === 'PUT') {
            if (!auth)
                return gate.unauthenticated(req, result);
            const res = await gate.putProfile(auth, await readProfileInput(req));
            if (!res.ok) {
                const status = res.reason === 'forbidden' ? 403 : res.reason === 'rate-limited' ? 429 : res.reason === 'unconfigured' ? 501 : 400;
                return json({ error: res.reason, ...('detail' in res ? { detail: res.detail } : {}) }, status);
            }
            return json({ name: res.profile.name, avatar: served(res.profile.avatar) });
        }
        if (rest === '/request' && method === 'POST') {
            const input = await body(req);
            // A filled honeypot gets the same answer a human gets: no signal back to
            // the bot about what tripped, and no row to clean up.
            if (input[honeypotField])
                return json({ status: 'pending' });
            if (!input.email)
                return json({ error: 'email required' }, 400);
            // `cleanSubject` caps and strips the name: it's an attacker-controlled
            // string destined for a table an admin reads, and for the subject an
            // approved grant greets them by.
            const res = await gate.requestAccess({
                email: input.email,
                name: input.name,
                note: input.note,
                subject: cleanSubject({ name: input.name }),
            }, req);
            if (res.status === 'invalid')
                return json({ status: 'invalid', error: "that doesn't look like an email address" }, 400);
            if (res.status === 'rate-limited')
                return json({ status: 'rate-limited', error: 'too many requests; try later' }, 429);
            // Never echo the request id or token back to an unauthenticated submitter.
            return json({ status: res.status });
        }
        // Decision links, reached from a mail client. GET renders a confirmation
        // page and commits nothing — mail scanners (Outlook Safe Links, corporate
        // gateways, antivirus) fetch every URL in a message, and a GET that decided
        // would let them approve requests in an admin's name. POST commits.
        if (rest === '/decide' && (method === 'GET' || method === 'POST')) {
            const token = method === 'GET' ? (url.searchParams.get('t') ?? '') : ((await formOrJson(req)).t ?? '');
            const view = await gate.decide(token, {
                commit: method === 'POST',
                // Only ever an authenticated admin; `requireAuth` decides whether the
                // absence of one is fatal.
                actor: auth && hasScope(auth, adminScope) && auth.kind === 'sso' ? auth.email : null,
            });
            const render = decisionPage ?? renderDecisionPage;
            return render(view, { appName: decisionAppName, action: `${basePath}/decide` });
        }
        // ---- admin --------------------------------------------------------------
        if (seg[0] === 'grants') {
            const a = await admin();
            if (a instanceof Response)
                return a;
            if (seg.length === 1 && method === 'GET') {
                // Revoked grants stay in the list by default: this is the ledger an
                // admin reads, and a row vanishing on revoke is indistinguishable from
                // a delete — it hides exactly the history revocation is evidence of.
                // `?active=1` opts out. (The *store* still defaults to active-only,
                // which is the right default for a gate check.)
                const includeRevoked = url.searchParams.get('active') !== '1';
                return reply('list', { grants: (await gate.list({ includeRevoked, ...listFilter(a) })).map(present) });
            }
            if (seg.length === 1 && method === 'POST') {
                const b = await body(req);
                if (!b.scopes?.length)
                    return json({ error: 'scopes required' }, 400);
                // Checked before minting, so a request that can't be honored in full
                // doesn't leave a link behind.
                const allowEmail = b.allowlist ? (b.email ?? '').trim().toLowerCase() : null;
                if (allowEmail !== null) {
                    if (!allowlist)
                        return json({ error: 'allowlist not configured' }, 501);
                    if (!isEmailish(allowEmail))
                        return json({ error: 'allowlist needs a valid email' }, 400);
                }
                // Unlike the request form, the supplier here is an admin, so an avatar
                // *is* accepted — and copied by `gate.mint`, so what lands in every
                // recipient's `<img src>` is our own bytes, not a third party's URL.
                const subject = cleanSubject({ name: b.subjectName });
                const recipient = b.email?.trim().toLowerCase();
                const avatar = b.avatar !== undefined
                    ? b.avatar
                    : recipient && isEmailish(recipient)
                        ? ((await gate.copyAvatar({ kind: 'gravatar', email: recipient }).catch(() => null))?.value ?? null)
                        : null;
                let minted;
                try {
                    minted = await gate.mint({
                        name: b.name ?? null,
                        note: b.note ?? null,
                        email: b.email ?? null,
                        subject: avatar ? { ...subject, avatar } : subject,
                        scopes: b.scopes,
                        maxRedeems: b.maxRedeems ?? null,
                        expiresAt: b.expiresInS ? Math.floor(Date.now() / 1000) + b.expiresInS : null,
                        sessionTtlS: b.sessionTtlS ?? null,
                        expiryEndsSessions: b.expiryEndsSessions ?? true,
                        service: !!b.service,
                        anon: !!b.anon,
                        ...(b.keepToken === undefined ? {} : { keepToken: !!b.keepToken }),
                        createdBy: creatorOf(a),
                    });
                }
                catch (e) {
                    if (e instanceof InvalidImageError)
                        return json({ error: 'invalid avatar', detail: e.message }, 400);
                    if (e instanceof ServiceGrantEmailError)
                        return json({ error: 'service links cannot have an email' }, 400);
                    throw e;
                }
                const { grant, token } = minted;
                const allowed = allowEmail !== null && allowlist
                    ? await allowForLink(allowlist, allowEmail, b.scopes, {
                        note: b.name?.trim() ? `with link "${b.name.trim()}"` : 'with a share link',
                        addedBy: a.kind === 'sso' ? a.email : creatorOf(a),
                    })
                    : null;
                // The only time the raw token is ever visible.
                return reply('mint', { grant: present(grant), token, ...(allowed ? { allowed } : {}) });
            }
            let id;
            try {
                id = seg[1] ? decodeURIComponent(seg[1]) : undefined;
            }
            catch {
                return json({ error: 'invalid grant id' }, 400);
            }
            if (id && seg[2] === 'revoke' && method === 'POST') {
                const owned = await ownedGrant(id, a);
                if (owned instanceof Response)
                    return owned;
                return reply('revoke', { ok: await gate.revoke(id) });
            }
            // Re-key a leaked link without losing its subject/scopes/expiry. Body
            // `{ endSessions: true }` also boots sessions minted from the old link.
            if (id && seg[2] === 'rotate' && method === 'POST') {
                const owned = await ownedGrant(id, a);
                if (owned instanceof Response)
                    return owned;
                const b = await body(req);
                const res = await gate.rotate(id, { endSessions: !!b.endSessions, ...(b.keepToken === undefined ? {} : { keepToken: !!b.keepToken }) });
                // The only time the re-keyed raw token is ever visible.
                return res ? reply('rotate', { id, token: res.token }) : json({ error: 'not found' }, 404);
            }
            // A kept key, read again (logged), kept from a paste (only the link's current key), or forgotten. Never in
            // the list payload: each read is its own request, and its own log row.
            if (id && seg[2] === 'token' && seg.length === 3) {
                const owned = await ownedGrant(id, a);
                if (owned instanceof Response)
                    return owned;
                const actor = a.kind === 'sso' ? a.email : null;
                if (method === 'GET') {
                    const token = await gate.revealToken(id, actor);
                    return token ? reply('token', { id, token }) : json({ error: 'not kept' }, 404);
                }
                if (method === 'PUT') {
                    const b = await body(req);
                    if (typeof b.token !== 'string' || !b.token)
                        return json({ error: 'token required' }, 400);
                    // Accept a whole pasted link, too: the key is its `keyParam`.
                    let token = b.token.trim();
                    try {
                        token = gate.presentedKey(new URL(token, 'https://x.invalid')) ?? token;
                    }
                    catch { /* not a URL: the bare key */ }
                    return (await gate.keepToken(id, token, actor)) ? reply('keep', { ok: true }) : json({ error: "that isn't this link's current key" }, 400);
                }
                if (method === 'DELETE')
                    return reply('forget', { ok: await gate.keepToken(id, null, actor) });
            }
            // Disable/enable are the reversible half: they stop new redemptions and
            // leave anyone already reading the page alone.
            if (id && (seg[2] === 'disable' || seg[2] === 'enable') && method === 'POST') {
                const owned = await ownedGrant(id, a);
                if (owned instanceof Response)
                    return owned;
                return reply(seg[2], { ok: seg[2] === 'disable' ? await gate.disable(id) : await gate.enable(id) });
            }
            if (id && seg.length === 2 && method === 'PATCH') {
                const owned = await ownedGrant(id, a);
                if (owned instanceof Response)
                    return owned;
                const b = await body(req);
                // Whitelisted, not spread: a PATCH body is admin-supplied but still
                // untrusted structure, and `createdBy` is not negotiable after minting.
                // The holder's face goes in as a ref, as at mint.
                const patch = {};
                if ('name' in b)
                    patch.name = b.name ?? null;
                if ('note' in b)
                    patch.note = b.note ?? null;
                if ('expiresAt' in b)
                    patch.expiresAt = b.expiresAt ?? null;
                if ('maxRedeems' in b)
                    patch.maxRedeems = b.maxRedeems ?? null;
                if ('sessionTtlS' in b)
                    patch.sessionTtlS = b.sessionTtlS ?? null;
                if ('expiryEndsSessions' in b)
                    patch.expiryEndsSessions = !!b.expiryEndsSessions;
                if ('service' in b)
                    patch.service = !!b.service;
                if ('anon' in b)
                    patch.anon = !!b.anon;
                if ('subjectName' in b)
                    patch.subjectName = b.subjectName ?? null;
                if ('avatar' in b)
                    patch.avatar = b.avatar ?? null;
                // Whoever may edit this link could mint these scopes on a new one, so
                // this grants nothing they couldn't already. Names only: the column is
                // space-separated, so one with a space or comma would come back as two.
                if ('scopes' in b) {
                    const scopes = b.scopes;
                    if (!Array.isArray(scopes) || !scopes.length || !scopes.every(s => typeof s === 'string' && /^[^\s,]+$/.test(s))) {
                        return json({ error: 'scopes must be a non-empty list of names' }, 400);
                    }
                    patch.scopes = [...new Set(scopes)];
                }
                // Binding an address is the admin attesting the holder is that person,
                // as minting with an email already is. Checked in full before the
                // update, so a request that can't be honored changes nothing.
                let allowEmail = null;
                if ('email' in b) {
                    const email = (b.email ?? '').trim().toLowerCase();
                    if (email && !isEmailish(email))
                        return json({ error: 'invalid email' }, 400);
                    patch.email = email || null;
                }
                if (b.allowlist) {
                    if (!allowlist)
                        return json({ error: 'allowlist not configured' }, 501);
                    if (!patch.email)
                        return json({ error: 'allowlist needs a valid email' }, 400);
                    allowEmail = patch.email;
                }
                if (patch.email || patch.scopes) {
                    const existing = await gate.byId(id);
                    if (!existing)
                        return json({ error: 'not found' }, 404);
                    // Binding an address to a dead link would only make an account by
                    // the back door; the allowlist panel is the front door. New scopes on
                    // one would change nothing, and read as if they had.
                    if (existing.revokedAt !== null)
                        return json({ error: 'link is revoked' }, 409);
                }
                let grant;
                try {
                    grant = await gate.update(id, patch, undefined, allowEmail ? ['allowlist'] : []);
                }
                catch (e) {
                    if (e instanceof InvalidImageError)
                        return json({ error: 'invalid avatar', detail: e.message }, 400);
                    if (e instanceof ServiceGrantEmailError)
                        return json({ error: 'service links cannot have an email' }, 400);
                    throw e;
                }
                if (!grant)
                    return json({ error: 'not found' }, 404);
                const allowed = allowEmail !== null && allowlist
                    ? await allowForLink(allowlist, allowEmail, grant.scopes, {
                        note: grant.name?.trim() ? `with link "${grant.name.trim()}"` : 'with a share link',
                        addedBy: a.kind === 'sso' ? a.email : creatorOf(a),
                    })
                    : null;
                return reply('update', { grant: present(grant), ...(allowed ? { allowed } : {}) });
            }
            if (id && seg[2] === 'activity' && method === 'GET') {
                if (!audit)
                    return json({ error: 'audit query not configured' }, 501);
                const owned = await ownedGrant(id, a);
                if (owned instanceof Response)
                    return owned;
                return reply('activity', await audit.activity(id));
            }
        }
        // End an email sign-in (its id is in the log's `signin` row), as `grants/<id>/revoke` ends a share link. Not for an
        // admin confined to their own links: a sign-in is no link's.
        if (seg[0] === 'signins' && seg.length === 3 && seg[2] === 'revoke' && method === 'POST') {
            const a = await admin();
            if (a instanceof Response)
                return a;
            if (scopeToCreator?.(a) !== undefined)
                return json({ error: 'not found' }, 404);
            if (!gate.emailSignIns)
                return json({ error: 'email sign-ins not kept' }, 501);
            let id;
            try {
                id = decodeURIComponent(seg[1]);
            }
            catch {
                return json({ error: 'invalid sign-in id' }, 400);
            }
            return reply('revokeSignIn', { ok: await gate.revokeSignIn(id) });
        }
        if (seg[0] === 'requests') {
            const a = await require(opts.requestScope ?? adminScope);
            if (a instanceof Response)
                return a;
            if (seg.length === 1 && method === 'GET') {
                const status = url.searchParams.get('status');
                return json({ requests: await gate.listRequests(status ? { status } : undefined) });
            }
            const id = seg[1];
            if (id && seg[2] === 'approve' && method === 'POST') {
                const b = await body(req);
                const res = await gate.approveRequest(id, creatorOf(a), { scopes: b.scopes });
                if (!res)
                    return json({ error: 'no pending request with that id' }, 404);
                return json({ request: res.request, grant: present(res.grant), token: res.token });
            }
            if (id && seg[2] === 'deny' && method === 'POST') {
                const request = await gate.denyRequest(id, creatorOf(a));
                if (!request)
                    return json({ error: 'no pending request with that id' }, 404);
                return json({ request });
            }
        }
        // The allowlist an SSO `policy` can consult: an admin manages "who is
        // allowed" as a table here, and (separately) an app wires `allowlistPolicy`
        // to enforce it. Hand-added rows are `source: 'manual'`; a directory sync
        // owns its own source and never touches these — so the panel and a `board@`
        // sync coexist in one table.
        if (seg[0] === 'allowed' && seg[1] === 'sync' && seg.length === 2 && method === 'POST') {
            // A bearer that matches `sync.token` stands in for an admin session (the
            // cron case). Compared as hashes so the check isn't a timing oracle.
            const bearer = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
            const byToken = !!sync?.token && !!bearer && (await hashToken(bearer)) === (await hashToken(sync.token));
            if (!byToken) {
                const a = await admin();
                if (a instanceof Response)
                    return a;
            }
            if (!sync)
                return json({ error: 'sync not configured' }, 501);
            try {
                return json({ ok: true, result: await sync.run() });
            }
            catch (e) {
                // The upstream directory is down or the credential is wrong: say so
                // rather than 500 — the previous membership stands until it works.
                return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 502);
            }
        }
        if (seg[0] === 'allowed') {
            const a = await admin();
            if (a instanceof Response)
                return a;
            if (!allowlist)
                return json({ error: 'allowlist not configured' }, 501);
            if (seg.length === 1 && method === 'GET') {
                return json({ allowed: await allowlist.list() });
            }
            if (seg.length === 1 && (method === 'POST' || method === 'PUT')) {
                const b = await body(req);
                const email = (b.email ?? '').trim().toLowerCase();
                if (!isEmailish(email))
                    return json({ error: 'valid email required' }, 400);
                if (!Array.isArray(b.scopes))
                    return json({ error: 'scopes must be an array' }, 400);
                const entry = {
                    email,
                    scopes: b.scopes,
                    source: 'manual',
                    note: b.note?.trim() || null,
                    addedBy: a.kind === 'sso' ? a.email : creatorOf(a),
                    updatedAt: Math.floor(Date.now() / 1000),
                };
                await allowlist.put(entry);
                return json({ entry });
            }
            // The email rides the path (`/allowed/foo%40bar.com`), so decode it; it
            // arrives percent-encoded because `@` is reserved in a path segment.
            const email = seg[1] ? decodeURIComponent(seg[1]) : '';
            if (email && seg.length === 2 && method === 'DELETE') {
                return json({ ok: await allowlist.remove(email.toLowerCase()) });
            }
        }
        // Preview a face before committing to it: the mint form and
        // `ProfilePanel` both show it. Answers a `data:` URI the browser downscales
        // and hands back to the mint/profile write (re-validated there, not
        // trusted) — so resizing needs no server-side image codec. An
        // admin or SSO principal only — a share-link visitor has nothing to set, and
        // shouldn't get a server that fetches images on request.
        if (rest === '/avatar' && method === 'POST') {
            if (!auth)
                return gate.unauthenticated(req, result);
            if (auth.kind !== 'sso' && !hasScope(auth, adminScope))
                return json({ error: 'forbidden' }, 403);
            const b = await body(req);
            try {
                const ref = b.ref?.trim()
                    ? parseAvatarRef(b.ref)
                    : b.email && isEmailish(b.email.trim())
                        ? { kind: 'gravatar', email: b.email.trim() }
                        : null;
                if (!ref)
                    return json({ error: 'ref or email required' }, 400);
                // Not the storage cap: the browser downscales this before handing it
                // back, and the mint then holds it to the storage cap.
                // `allowSvg`: an SVG comes back for the browser to draw to pixels; the
                // write that stores a face never accepts one (see `FetchAvatarOptions`).
                const img = await gate.fetchAvatar(ref, { maxBytes: MAX_PREVIEW_AVATAR_BYTES, allowSvg: true });
                return json({ avatar: img ? bytesToDataUri(img.type, img.bytes) : null, source: img?.source ?? ref.kind });
            }
            catch (e) {
                if (e instanceof InvalidImageError)
                    return json({ error: 'invalid avatar', detail: e.message }, 400);
                throw e;
            }
        }
        // The bytes behind a stored `asset://` avatar, from our own origin. Any
        // session will do (the id is unguessable, and faces aren't secrets from
        // someone already let in); an anonymous request gets nothing.
        if (seg[0] === 'avatar' && seg.length === 2 && method === 'GET') {
            if (!auth)
                return gate.unauthenticated(req, result);
            const asset = await gate.getAsset(seg[1]);
            if (!asset)
                return json({ error: 'not found' }, 404);
            return new Response(new Uint8Array(asset.bytes), {
                headers: {
                    'content-type': asset.type,
                    // An id is never reused for different bytes: a new face is a new id.
                    'cache-control': 'private, max-age=31536000, immutable',
                    'x-content-type-options': 'nosniff',
                    'content-security-policy': "default-src 'none'",
                },
            });
        }
        if (rest === '/log' && method === 'GET') {
            const a = await admin();
            if (a instanceof Response)
                return a;
            if (!audit)
                return json({ error: 'audit query not configured' }, 501);
            const grantId = url.searchParams.get('grant') ?? undefined;
            const limit = Number(url.searchParams.get('limit')) || 100;
            return reply('log', { events: await audit.recent({ grantId, limit, ...listFilter(a) }) });
        }
        return json({ error: 'not found' }, 404);
        /** 404 (not 403) for someone else's grant: don't confirm that an id exists. */
        async function ownedGrant(id, a) {
            if (!scopeToCreator)
                return true;
            const mine = await gate.list({ includeRevoked: true, createdBy: scopeToCreator(a) });
            return mine.some(g => g.id === id) ? true : json({ error: 'not found' }, 404);
        }
    };
}
