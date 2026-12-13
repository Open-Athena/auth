import { SELECTION_HEADER } from './accounts.js'
import type {
  AuthResponses, GrantListInput, GrantUpdateInput, LogInput, MintInput, RotateInput,
} from '../core/http.js'

export interface AuthClientOptions {
  basePath?: string
  fetch?: typeof globalThis.fetch
}

export class AuthClientError extends Error {
  constructor(public readonly status: number, public readonly body: unknown) {
    super(`Auth request failed (${status})`)
    this.name = 'AuthClientError'
  }
}

function segment(id: string): string {
  if (!id || id === '.' || id === '..') throw new TypeError('Expected a nonempty, non-dot path segment')
  return encodeURIComponent(id)
}

export function createAuthClient({ basePath = '/api/auth', fetch = globalThis.fetch }: AuthClientOptions = {}) {
  const base = basePath.replace(/\/+$/, '')
  /** The selection context the last identity response carried (retained-login mode), sent back on sign-out. */
  let selection: string | null = null
  async function request<K extends keyof AuthResponses>(
    path: string,
    method = 'GET',
    input?: unknown,
    headers: Record<string, string> = {},
  ): Promise<AuthResponses[K]> {
    const response = await fetch(`${base}${path}`, {
      method,
      credentials: 'same-origin',
      ...(input === undefined
        ? Object.keys(headers).length ? { headers } : {}
        : {
            headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify(input),
          }),
    })
    let body: unknown
    try {
      const text = await response.text()
      body = text || null
      if (text) {
        try { body = JSON.parse(text) } catch (error) {
          if (response.ok) throw error
        }
      }
    } catch (error) {
      if (response.ok) throw error
      throw new AuthClientError(response.status, undefined)
    }
    if (!response.ok) throw new AuthClientError(response.status, body)
    const sel = (body as { selection?: unknown } | null)?.selection
    if (typeof sel === 'string') selection = sel
    return body as AuthResponses[K]
  }
  const grantPath = (id: string) => `/grants/${segment(id)}`
  return {
    /** Where these routes are mounted, without a trailing slash. */
    basePath: base,
    whoami: () => request<'whoami'>('/whoami'),
    /**
     * In retained-login mode, signs out of one account: the selection passed
     * here, for a page whose identity came from elsewhere (`useWhoami`), else the
     * one this client last saw. A stale one is refused with 409.
     */
    logout: (input: { selection?: string | null } = {}) => {
      const sent = input.selection ?? selection
      return request<'logout'>('/logout', 'POST', undefined, sent ? { [SELECTION_HEADER]: sent } : {})
    },
    grants: {
      mint: (input: MintInput) => request<'mint'>('/grants', 'POST', input),
      list: ({ active }: GrantListInput = {}) => request<'list'>(`/grants${active ? '?active=1' : ''}`),
      update: (id: string, patch: GrantUpdateInput) => request<'update'>(grantPath(id), 'PATCH', patch),
      revoke: (id: string) => request<'revoke'>(`${grantPath(id)}/revoke`, 'POST'),
      disable: (id: string) => request<'disable'>(`${grantPath(id)}/disable`, 'POST'),
      enable: (id: string) => request<'enable'>(`${grantPath(id)}/enable`, 'POST'),
      rotate: (id: string, input: RotateInput = {}) => request<'rotate'>(`${grantPath(id)}/rotate`, 'POST', input),
      activity: (id: string) => request<'activity'>(`${grantPath(id)}/activity`),
      /** A kept link's key (404 when none is kept). Logged server-side. */
      token: (id: string) => request<'token'>(`${grantPath(id)}/token`),
      /** Keep this link's current key (a pasted key or link), without rotating it. */
      keepToken: (id: string, token: string) => request<'keep'>(`${grantPath(id)}/token`, 'PUT', { token }),
      forgetToken: (id: string) => request<'forget'>(`${grantPath(id)}/token`, 'DELETE'),
    },
    signIns: {
      /** End an email sign-in (the id in the log's `signin` row, after `link:` or `code:`) and the session it minted. */
      revoke: (id: string) => request<'revokeSignIn'>(`/signins/${segment(id)}/revoke`, 'POST'),
    },
    log: ({ grant, limit }: LogInput = {}) => {
      const query = new URLSearchParams()
      if (grant !== undefined) query.set('grant', grant)
      if (limit !== undefined) query.set('limit', String(limit))
      return request<'log'>(`/log${query.size ? `?${query}` : ''}`)
    },
  }
}

export type AuthClient = ReturnType<typeof createAuthClient>

/** Just the query a share link adds (`?key=…`), for pasting onto a URL of your own. `param` is the gate's `keyParam`. */
export function shareKey(token: string, param = 'key'): string {
  return `?${new URLSearchParams({ [param]: token })}`
}

/**
 * `target` (default this page) carrying the key, under `param` (the gate's `keyParam`, default `key`). Built locally:
 * the token is never sent to a server by this helper.
 */
export function shareUrl(token: string, target?: string, param = 'key'): string {
  if (target === undefined) {
    if (typeof location === 'undefined') throw new Error('shareUrl requires a target outside the browser')
    target = location.href
  }
  const url = new URL(target)
  url.searchParams.set(param, token)
  return url.href
}
