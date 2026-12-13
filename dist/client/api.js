import { SELECTION_HEADER } from './accounts.js';
export class AuthClientError extends Error {
    status;
    body;
    constructor(status, body) {
        super(`Auth request failed (${status})`);
        this.status = status;
        this.body = body;
        this.name = 'AuthClientError';
    }
}
function segment(id) {
    if (!id || id === '.' || id === '..')
        throw new TypeError('Expected a nonempty, non-dot path segment');
    return encodeURIComponent(id);
}
export function createAuthClient({ basePath = '/api/auth', fetch = globalThis.fetch } = {}) {
    const base = basePath.replace(/\/+$/, '');
    /** The selection context the last identity response carried (retained-login mode), sent back on sign-out. */
    let selection = null;
    async function request(path, method = 'GET', input, headers = {}) {
        const response = await fetch(`${base}${path}`, {
            method,
            credentials: 'same-origin',
            ...(input === undefined
                ? Object.keys(headers).length ? { headers } : {}
                : {
                    headers: { 'content-type': 'application/json', ...headers },
                    body: JSON.stringify(input),
                }),
        });
        let body;
        try {
            const text = await response.text();
            body = text || null;
            if (text) {
                try {
                    body = JSON.parse(text);
                }
                catch (error) {
                    if (response.ok)
                        throw error;
                }
            }
        }
        catch (error) {
            if (response.ok)
                throw error;
            throw new AuthClientError(response.status, undefined);
        }
        if (!response.ok)
            throw new AuthClientError(response.status, body);
        const sel = body?.selection;
        if (typeof sel === 'string')
            selection = sel;
        return body;
    }
    const grantPath = (id) => `/grants/${segment(id)}`;
    return {
        /** Where these routes are mounted, without a trailing slash. */
        basePath: base,
        whoami: () => request('/whoami'),
        /**
         * In retained-login mode, signs out of one account: the selection passed
         * here, for a page whose identity came from elsewhere (`useWhoami`), else the
         * one this client last saw. A stale one is refused with 409.
         */
        logout: (input = {}) => {
            const sent = input.selection ?? selection;
            return request('/logout', 'POST', undefined, sent ? { [SELECTION_HEADER]: sent } : {});
        },
        grants: {
            mint: (input) => request('/grants', 'POST', input),
            list: ({ active } = {}) => request(`/grants${active ? '?active=1' : ''}`),
            update: (id, patch) => request(grantPath(id), 'PATCH', patch),
            revoke: (id) => request(`${grantPath(id)}/revoke`, 'POST'),
            disable: (id) => request(`${grantPath(id)}/disable`, 'POST'),
            enable: (id) => request(`${grantPath(id)}/enable`, 'POST'),
            rotate: (id, input = {}) => request(`${grantPath(id)}/rotate`, 'POST', input),
            activity: (id) => request(`${grantPath(id)}/activity`),
            /** A kept link's key (404 when none is kept). Logged server-side. */
            token: (id) => request(`${grantPath(id)}/token`),
            /** Keep this link's current key (a pasted key or link), without rotating it. */
            keepToken: (id, token) => request(`${grantPath(id)}/token`, 'PUT', { token }),
            forgetToken: (id) => request(`${grantPath(id)}/token`, 'DELETE'),
        },
        signIns: {
            /** End an email sign-in (the id in the log's `signin` row, after `link:` or `code:`) and the session it minted. */
            revoke: (id) => request(`/signins/${segment(id)}/revoke`, 'POST'),
        },
        log: ({ grant, limit } = {}) => {
            const query = new URLSearchParams();
            if (grant !== undefined)
                query.set('grant', grant);
            if (limit !== undefined)
                query.set('limit', String(limit));
            return request(`/log${query.size ? `?${query}` : ''}`);
        },
    };
}
/** Just the query a share link adds (`?key=…`), for pasting onto a URL of your own. `param` is the gate's `keyParam`. */
export function shareKey(token, param = 'key') {
    return `?${new URLSearchParams({ [param]: token })}`;
}
/**
 * `target` (default this page) carrying the key, under `param` (the gate's `keyParam`, default `key`). Built locally:
 * the token is never sent to a server by this helper.
 */
export function shareUrl(token, target, param = 'key') {
    if (target === undefined) {
        if (typeof location === 'undefined')
            throw new Error('shareUrl requires a target outside the browser');
        target = location.href;
    }
    const url = new URL(target);
    url.searchParams.set(param, token);
    return url.href;
}
