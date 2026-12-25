#!/usr/bin/env node
/**
 * The broker's app registry from a terminal: the same table as `/admin`, through
 * `wrangler d1 execute`. Holding the Cloudflare token is what authorizes this.
 * Run from anywhere, with the token in the environment (`direnv exec`):
 *
 *   oa-client.mjs list
 *   oa-client.mjs create oa-jobs --name 'Job descriptions' --callback https://jobs.oa.dev/auth/oa/callback | wrangler secret put OA_LOGIN_CLIENT_SECRET
 *   oa-client.mjs rotate oa-jobs | wrangler secret put OA_LOGIN_CLIENT_SECRET
 *   oa-client.mjs set-callbacks oa-jobs --callback https://jobs.oa.dev/auth/oa/callback
 *   oa-client.mjs create oa-hf-usage-preview --preview --name 'HF usage (PR previews)' \
 *     --callback 'https://*.oa-hf-usage.pages.dev/auth/oa/callback' | gcloud secrets create … --data-file=-
 *   oa-client.mjs set-source oa-hf-usage-preview --repo Open-Athena/disky --label 'pr-{n}' --environment preview/hf
 *   oa-client.mjs set-source oa-hf-usage-preview --clear
 *   oa-client.mjs set-consent-ttl oa-hf-usage-preview --days 0
 *   oa-client.mjs set-consent-ttl oa-hf-usage-preview --clear
 *   oa-client.mjs disable oa-jobs
 *   oa-client.mjs enable oa-jobs
 *
 * `create` and `rotate` print the secret to stdout, for piping, and refuse a
 * terminal. `create --secret-hash <hash>` registers an app whose secret already
 * exists. `--preview` makes a PR-preview client (fixed once made), whose
 * callbacks may use `https://*.<host>/<path>` for a host in `wrangler.toml`'s
 * `PREVIEW_HOST_SUFFIXES`. `set-source` names a preview client's GitHub repo
 * and which host label is which PR (`--label`, default `pr-{n}`), for the
 * consent page to show that PR, and optionally the GitHub environment its
 * preview workflow records deployments in (`--environment`). `set-consent-ttl`
 * sets how long a preview client's consent click lasts (`--days`, at most 30; 0
 * asks at every sign-in), or `--clear`s it back to 7 days. `--local` uses the local dev database. Needs
 * `pnpm build` at the root.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

/** `wrangler.toml`'s D1 binding: wrangler takes it in place of the database's name, which differs per deployment. */
const DB = 'DB'
const brokerDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** A SQL string literal: wrangler's `--command` takes no bound parameters. */
export const lit = s => `'${String(s).replaceAll("'", "''")}'`

const event = (id, action, actor, at, detail = null) =>
  `INSERT INTO provider_client_events (client_id, action, actor, at, detail) VALUES (${lit(id)}, ${lit(action)}, ${lit(actor)}, ${at}, ${detail === null ? 'NULL' : lit(detail)})`

export const existsSql = id => `SELECT id FROM provider_clients WHERE id = ${lit(id)}`

export const listSql = 'SELECT id, name, redirect_uris, disabled_at FROM provider_clients ORDER BY id'

export const isPreviewSql = id => `SELECT client_id FROM provider_preview_clients WHERE client_id = ${lit(id)}`

export const createSql = ({ id, name, secretHash, redirectUris, preview = false }, actor, at) => {
  const uris = JSON.stringify(redirectUris)
  return [
    `INSERT INTO provider_clients (id, name, secret_hash, redirect_uris, created_at, created_by, updated_at, updated_by) VALUES (${lit(id)}, ${lit(name)}, ${lit(secretHash)}, ${lit(uris)}, ${at}, ${lit(actor)}, ${at}, ${lit(actor)})`,
    ...(preview ? [`INSERT INTO provider_preview_clients (client_id) VALUES (${lit(id)})`] : []),
    event(id, 'create', actor, at, uris),
  ].join('; ')
}

export const previewSourceSql = id => `SELECT source FROM provider_preview_sources WHERE client_id = ${lit(id)}`

/** Set (or, with `source` null, clear) a preview client's PR source, logged as an update from `old`. */
export const setPreviewSourceSql = (id, source, old, actor, at) =>
  [
    source
      ? `INSERT INTO provider_preview_sources (client_id, source) VALUES (${lit(id)}, ${lit(JSON.stringify(source))}) ON CONFLICT (client_id) DO UPDATE SET source = excluded.source`
      : `DELETE FROM provider_preview_sources WHERE client_id = ${lit(id)}`,
    `UPDATE provider_clients SET updated_at = ${at}, updated_by = ${lit(actor)} WHERE id = ${lit(id)}`,
    event(id, 'update', actor, at, JSON.stringify({ previewSource: [old, source] })),
  ].join('; ')

export const previewConsentTtlSql = id => `SELECT ttl_s FROM provider_preview_consent_ttls WHERE client_id = ${lit(id)}`

/** Set (or, with `ttlS` null, clear to the default) a preview client's consent TTL, logged as an update from `old`. */
export const setPreviewConsentTtlSql = (id, ttlS, old, actor, at) =>
  [
    ttlS === null
      ? `DELETE FROM provider_preview_consent_ttls WHERE client_id = ${lit(id)}`
      : `INSERT INTO provider_preview_consent_ttls (client_id, ttl_s) VALUES (${lit(id)}, ${Number(ttlS)}) ON CONFLICT (client_id) DO UPDATE SET ttl_s = excluded.ttl_s`,
    `UPDATE provider_clients SET updated_at = ${at}, updated_by = ${lit(actor)} WHERE id = ${lit(id)}`,
    event(id, 'update', actor, at, JSON.stringify({ previewConsentTtlS: [old, ttlS] })),
  ].join('; ')

/** Where callbacks may point: `wrangler.toml`'s `CLIENT_REDIRECT_DOMAIN` (one domain, or several comma-separated), as `/admin` has it. */
export const redirectDomains = toml => {
  const ds = (/^CLIENT_REDIRECT_DOMAIN\s*=\s*"([^"]*)"/m.exec(toml)?.[1] ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  if (!ds.length) throw new Error('wrangler.toml sets no CLIENT_REDIRECT_DOMAIN')
  return ds
}

/** The hosts a preview client's pattern may cover: `wrangler.toml`'s `PREVIEW_HOST_SUFFIXES`, what the deployed broker has. */
export const previewSuffixes = toml =>
  (/^PREVIEW_HOST_SUFFIXES\s*=\s*"([^"]*)"/m.exec(toml)?.[1] ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)

export const rotateSql = (id, secretHash, actor, at) =>
  [`UPDATE provider_clients SET secret_hash = ${lit(secretHash)}, updated_at = ${at}, updated_by = ${lit(actor)} WHERE id = ${lit(id)}`, event(id, 'rotate', actor, at)].join('; ')

export const setDisabledSql = (id, disabled, actor, at) =>
  [
    `UPDATE provider_clients SET disabled_at = ${disabled ? at : 'NULL'}, updated_at = ${at}, updated_by = ${lit(actor)} WHERE id = ${lit(id)}`,
    event(id, disabled ? 'disable' : 'enable', actor, at),
  ].join('; ')

export const setCallbacksSql = (id, redirectUris, actor, at) => {
  const uris = JSON.stringify(redirectUris)
  return [`UPDATE provider_clients SET redirect_uris = ${lit(uris)}, updated_at = ${at}, updated_by = ${lit(actor)} WHERE id = ${lit(id)}`, event(id, 'update', actor, at, uris)].join('; ')
}

function execute(sql, local) {
  const [cmd, where] = local ? ['npx', ['wrangler']] : [resolve(brokerDir, 'scripts/oa-wrangler.sh'), []]
  const args = [...where, 'd1', 'execute', DB, local ? '--local' : '--remote', '--json', '--command', sql]
  const r = spawnSync(cmd, args, { cwd: brokerDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, CI: '1' } })
  if (r.status !== 0) throw new Error(`wrangler failed: ${r.stdout}`)
  return JSON.parse(r.stdout)
}

const die = message => {
  console.error(message)
  process.exit(1)
}

async function main() {
  const { values: o, positionals: [command, id] } = parseArgs({
    allowPositionals: true,
    options: {
      callback: { type: 'string', multiple: true, default: [] },
      clear: { type: 'boolean', default: false },
      days: { type: 'string' },
      environment: { type: 'string' },
      label: { type: 'string', default: 'pr-{n}' },
      local: { type: 'boolean', default: false },
      name: { type: 'string' },
      preview: { type: 'boolean', default: false },
      repo: { type: 'string' },
      'secret-hash': { type: 'string' },
    },
  })
  const { clientIdProblem, hashClientSecret, mintClientSecret, previewConsentTtlProblem, previewSourceProblem, redirectUriProblem } = await import('../../dist/provider/index.js')
  const actor = `cli:${process.env.USER ?? 'unknown'}`
  const at = Math.floor(Date.now() / 1000)
  const run = sql => execute(sql, o.local)
  const exists = () => run(existsSql(id))[0].results.length > 0
  const callbacks = preview => {
    if (!o.callback.length) die('--callback is required')
    const toml = readFileSync(resolve(brokerDir, 'wrangler.toml'), 'utf8')
    const allow = preview ? { previewSuffixes: previewSuffixes(toml) } : {}
    for (const uri of o.callback) {
      const p = redirectUriProblem(uri, redirectDomains(toml), allow)
      if (p) die(p)
    }
    return o.callback
  }
  const refuseTerminal = () => {
    if (process.stdout.isTTY) die('refusing to print a client secret to a terminal: pipe it into a secret store')
  }
  if (command === 'list') {
    for (const c of run(listSql)[0].results) console.log([c.id, c.disabled_at === null ? 'active' : 'disabled', c.name, ...JSON.parse(c.redirect_uris)].join('\t'))
    return
  }
  if (!id) die(`usage: oa-client.mjs list | {create,rotate,set-callbacks,set-source,set-consent-ttl,disable,enable} <id>`)
  switch (command) {
    case 'create': {
      const idProblem = clientIdProblem(id)
      if (idProblem) die(idProblem)
      if (!o.name) die('--name is required')
      const redirectUris = callbacks(o.preview)
      const given = o['secret-hash']
      if (!given) refuseTerminal()
      if (exists()) die(`${id} is taken`)
      const secret = given ? null : mintClientSecret()
      run(createSql({ id, name: o.name, secretHash: given ?? (await hashClientSecret(secret)), redirectUris, preview: o.preview }, actor, at))
      if (secret) process.stdout.write(secret)
      break
    }
    case 'rotate': {
      refuseTerminal()
      if (!exists()) die(`no client ${id}`)
      const secret = mintClientSecret()
      run(rotateSql(id, await hashClientSecret(secret), actor, at))
      process.stdout.write(secret)
      break
    }
    case 'set-callbacks': {
      if (!exists()) die(`no client ${id}`)
      const redirectUris = callbacks(run(isPreviewSql(id))[0].results.length > 0)
      run(setCallbacksSql(id, redirectUris, actor, at))
      break
    }
    case 'set-source': {
      if (o.clear === Boolean(o.repo)) die('set-source takes --repo (and optionally --label), or --clear')
      if (!run(isPreviewSql(id))[0].results.length) die(`${id} is not a preview client`)
      const source = o.clear ? null : { provider: 'github', repo: o.repo, label: o.label, ...(o.environment ? { environment: o.environment } : {}) }
      const problem = source && previewSourceProblem(source)
      if (problem) die(problem)
      const old = run(previewSourceSql(id))[0].results[0]?.source
      run(setPreviewSourceSql(id, source, old ? JSON.parse(old) : null, actor, at))
      break
    }
    case 'set-consent-ttl': {
      if (o.clear === (o.days !== undefined)) die('set-consent-ttl takes --days (0: every sign-in), or --clear')
      if (!run(isPreviewSql(id))[0].results.length) die(`${id} is not a preview client`)
      const ttlS = o.clear ? null : Math.round(Number(o.days) * 86400)
      const problem = ttlS !== null && (o.days.trim() === '' || previewConsentTtlProblem(ttlS))
      if (problem) die(`--days: ${problem === true ? 'a number' : problem}`)
      const old = run(previewConsentTtlSql(id))[0].results[0]?.ttl_s ?? null
      run(setPreviewConsentTtlSql(id, ttlS, old, actor, at))
      break
    }
    case 'disable':
    case 'enable':
      if (!exists()) die(`no client ${id}`)
      run(setDisabledSql(id, command === 'disable', actor, at))
      break
    default:
      die(`unknown command: ${command}`)
  }
  console.error(`${command} ${id}: done`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main()
