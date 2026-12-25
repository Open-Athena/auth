/**
 * Who a broker admits, and where its apps' callbacks may point: `WORKSPACE_DOMAIN` and
 * `CLIENT_REDIRECT_DOMAIN` from `wrangler.toml`.
 *
 * With `WORKSPACE_DOMAIN` a domain, only that Google Workspace's accounts get in (Google's
 * `hd` hint, and the id_token's `hd` must match). With `WORKSPACE_DOMAIN = "*"` the broker is
 * open: any Google account with a verified email. Unset or blank is refused rather than read
 * as open, so a lost or misspelled line can't open a Workspace's broker to everyone. Either
 * way the broker only says who someone is; each app decides what they may do
 * (`specs/open-broker.md`).
 */
import { anyEmailPolicy, domainPolicy, type EmailPolicy } from '@open-athena/auth'

/** The Workspace domain, or undefined for an open broker (`*`). */
export function workspaceOf(raw: string | undefined): string | undefined {
  const workspace = raw?.trim().replace(/^@/, '').toLowerCase()
  if (!workspace) throw new Error('WORKSPACE_DOMAIN is not configured: a Workspace domain, or "*" for an open broker')
  return workspace === '*' ? undefined : workspace
}

/** Callbacks must be https under one of these (or loopback): one domain, or several comma-separated. */
export function redirectDomainsOf(raw: string | undefined): string[] {
  const domains = (raw ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  if (!domains.length) throw new Error('CLIENT_REDIRECT_DOMAIN is not configured')
  return domains
}

export const brokerPolicy = (workspace: string | undefined, scope: string): EmailPolicy =>
  workspace ? domainPolicy([workspace], [scope]) : anyEmailPolicy([scope])

/** The Google flow's Workspace restriction: the `hd` hint and the id_token check, or neither. */
export const googleRestriction = (workspace: string | undefined): { hostedDomain?: string; authParams: Record<string, string> } =>
  workspace ? { hostedDomain: workspace, authParams: { hd: workspace } } : { authParams: {} }
