/**
 * A public site's telemetry, for its admins: server-rendered pages (no script), so a site with no sign-in and no admin
 * UI of its own needs nothing but the mount.
 *
 *   GET  <base>                 bursts (visits), newest first             ?before=<cursor>
 *   GET  <base>/bursts/:id      one burst: its lines, its sessions
 *   GET  <base>/sessions/:sid   one session's event timeline (the session log)
 *   GET  <base>/errors          errors by fingerprint                     ?days=7 &page=
 *   GET  <base>/errors/:fp      one fingerprint's occurrences             ?before=<cursor>
 *   POST <base>/signout
 */
import type { ActivityStore } from '../activity/types.js'
import { sessionTag } from '../activity/render.js'
import type { SessionLogStore } from '../session-log/store.js'
import type { AdminAccess } from './admin.js'

export interface PagesOptions {
  db: D1Database
  activity: Pick<ActivityStore, 'get'>
  sessions: Pick<SessionLogStore, 'sessionDetail'>
  admin: AdminAccess | null
  base: string
  timeZone: string
  /** Configuration problems, shown on every page. */
  problems: readonly string[]
}

export const PAGE_SIZE = 50

const esc = (s: unknown): string => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)

const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"

const STYLE = `
:root { color-scheme: light dark; --fg: #1a1a1a; --bg: #fafafa; --muted: #666; --accent: #2563eb; --border: #ddd; --bad: #b42318 }
@media (prefers-color-scheme: dark) { :root { --fg: #eee; --bg: #121212; --muted: #999; --accent: #60a5fa; --border: #333; --bad: #f97066 } }
body { font: 15px/1.5 system-ui, sans-serif; color: var(--fg); background: var(--bg); margin: 0 auto; padding: 1rem; max-width: 72rem }
nav { display: flex; gap: 1rem; align-items: center; border-bottom: 1px solid var(--border); padding-bottom: 0.5rem; margin-bottom: 1rem }
nav form { margin-left: auto }
a { color: var(--accent) }
h1 { font-size: 1.2rem; margin: 0.5rem 0 }
table { border-collapse: collapse; width: 100%; font-size: 0.9rem }
td, th { text-align: left; padding: 0.3rem 0.6rem 0.3rem 0; border-bottom: 1px solid var(--border); vertical-align: top }
th { color: var(--muted); font-weight: 500 }
code { font: 0.85em ui-monospace, monospace; overflow-wrap: anywhere }
.muted { color: var(--muted) }
.bad { color: var(--bad) }
.problems { border: 1px solid var(--bad); color: var(--bad); border-radius: 6px; padding: 0.5rem 0.75rem; margin-bottom: 1rem }
.pager { margin: 1rem 0; display: flex; gap: 1rem }
button { font: inherit; background: none; border: 0; color: var(--accent); text-decoration: underline; cursor: pointer; padding: 0 }
pre { white-space: pre-wrap; font: 0.8em ui-monospace, monospace; margin: 0.2rem 0 }
.t { white-space: nowrap }
@media (max-width: 640px) { body { padding: 0.75rem } .wide { display: none } }
`

const clocks = new Map<string, Intl.DateTimeFormat>()
/** `2026-12-24 14:05 EST` in the site's zone (`ts` in seconds); with `seconds`, `14:05:09` (`ts` in milliseconds). */
export function fmtTime(ts: number, timeZone: string, o: { seconds?: boolean } = {}): string {
  let f = clocks.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
    })
    clocks.set(timeZone, f)
  }
  const p = Object.fromEntries(f.formatToParts(new Date(o.seconds ? ts : ts * 1000)).map(x => [x.type, x.value]))
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}${o.seconds ? `:${p.second}` : ''} ${p.timeZoneName}`
}

/** A page cursor: `<epoch s>.<id>`. */
const cursorOf = (ts: number, id: string): string => `${ts}.${id}`
function parseCursor(raw: string | null): { ts: number; id: string } | null {
  const m = raw ? /^(\d{1,12})\.(.{1,512})$/s.exec(raw) : null
  return m ? { ts: Number(m[1]), id: m[2]! } : null
}

const html = (body: string, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', ...headers },
  })

const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

interface BurstRow { id: string; actor_name: string; via: string; first_ts: number; last_ts: number }
interface KindCount { burst_id: string; kind: string; n: number }

export function telemetryPages(o: PagesOptions) {
  const { db, base, timeZone } = o
  const at = (ts: number) => fmtTime(ts, timeZone)
  const sql = (text: string, ...args: (string | number)[]) => db.prepare(text).bind(...args)

  function layout(title: string, body: string, signedIn: boolean): string {
    const problems = o.problems.length
      ? `<div class="problems">Telemetry is misconfigured:<ul>${o.problems.map(p => `<li>${esc(p)}</li>`).join('')}</ul></div>`
      : ''
    const signOut = signedIn && o.admin?.signOutCookies ? `<form method="post" action="${esc(`${base}/signout`)}"><button>Sign out</button></form>` : ''
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · telemetry</title><style>${STYLE}</style></head>
<body><nav><a href="${esc(base)}">Visits</a><a href="${esc(`${base}/errors`)}">Errors</a>${signOut}</nav>
${problems}<h1>${esc(title)}</h1>
${body}
</body></html>
`
  }

  /** The admin, or the response for someone who isn't: a 302 to sign in, or a page saying why not. */
  async function gate(req: Request, url: URL): Promise<{ who: string } | Response> {
    if (!o.admin) return html(layout('Not set up', '<p>No admin access is configured for this site’s telemetry.</p>', false), 503)
    const admin = await o.admin.requireAdmin(req)
    if (!(admin instanceof Response)) return admin
    if (admin.status === 401 && o.admin.signInUrl) {
      const error = url.searchParams.get('error') ?? url.searchParams.get('sso')
      // A sign-in that just failed lands here with why: say so, rather than bouncing again.
      if (error) {
        return html(layout('Not signed in', `<p class="bad">Sign-in failed: <code>${esc(error)}</code></p>
<p><a href="${esc(o.admin.signInUrl(base))}">Try again</a></p>`, false), 401)
      }
      return new Response(null, { status: 302, headers: { location: o.admin.signInUrl(`${url.pathname}${url.search}`), 'cache-control': 'no-store' } })
    }
    if (admin.status === 403) return html(layout('Not an admin', '<p>This account can’t read this site’s telemetry.</p>', true), 403)
    return html(layout('Not available', '<p>Admin sign-in isn’t set up for this site.</p>', false), admin.status)
  }

  async function bursts(url: URL): Promise<string> {
    const before = parseCursor(url.searchParams.get('before'))
    const rows = (await (before
      ? sql(`SELECT id, actor_name, via, first_ts, last_ts FROM activity_bursts WHERE purging = 0 AND (last_ts, id) < (?, ?)
          ORDER BY last_ts DESC, id DESC LIMIT ?`, before.ts, before.id, PAGE_SIZE + 1)
      : sql(`SELECT id, actor_name, via, first_ts, last_ts FROM activity_bursts WHERE purging = 0
          ORDER BY last_ts DESC, id DESC LIMIT ?`, PAGE_SIZE + 1)).all<BurstRow>()).results
    const page = rows.slice(0, PAGE_SIZE)
    const counts = new Map<string, Record<string, number>>()
    if (page.length) {
      const marks = page.map(() => '?').join(', ')
      const all = (await sql(`SELECT burst_id, kind, COUNT(*) AS n FROM activity_events WHERE burst_id IN (${marks}) GROUP BY burst_id, kind`,
        ...page.map(b => b.id)).all<KindCount>()).results
      for (const c of all) counts.set(c.burst_id, { ...counts.get(c.burst_id), [c.kind]: c.n })
    }
    const body = page.map(b => {
      const c = counts.get(b.id) ?? {}
      const errors = c.error ?? 0
      const pages = (c.view ?? 0) + (c.nav ?? 0)
      return `<tr><td class="t"><a href="${esc(`${base}/bursts/${encodeURIComponent(b.id)}`)}">${esc(at(b.first_ts))}</a></td>
<td>${esc(b.actor_name)}</td><td>${plural(pages, 'page')}</td><td${errors ? ' class="bad"' : ''}>${errors ? plural(errors, 'error') : ''}</td>
<td class="muted wide">${b.last_ts > b.first_ts ? `${Math.round((b.last_ts - b.first_ts) / 60)} min` : ''}</td></tr>`
    }).join('\n')
    const last = page.at(-1)
    const next = rows.length > PAGE_SIZE && last ? `<a href="${esc(`${base}?before=${encodeURIComponent(cursorOf(last.last_ts, last.id))}`)}">Older</a>` : ''
    return page.length
      ? `<table><thead><tr><th>Started</th><th>Who</th><th>Pages</th><th>Errors</th><th class="wide">Length</th></tr></thead><tbody>
${body}
</tbody></table><div class="pager">${before ? `<a href="${esc(base)}">Newest</a>` : ''}${next}</div>`
      : '<p class="muted">No visits yet.</p>'
  }

  async function burst(id: string): Promise<Response> {
    const b = await o.activity.get(id)
    if (!b) return html(layout('No such visit', '<p>It may have aged out.</p>', true), 404)
    const lines = b.lines.map(l => `<tr><td class="t">${esc(at(l.ts))}</td><td>${l.sessionId ? `<a href="${esc(`${base}/sessions/${encodeURIComponent(l.sessionId)}`)}">${esc(sessionTag(l.sessionId))}</a>` : ''}</td>
<td${l.kind === 'error' ? ' class="bad"' : ''}>${esc(l.kind)}</td><td>${l.fp ? `<a href="${esc(`${base}/errors/${encodeURIComponent(l.fp)}`)}"><code>${esc(l.line ?? '')}</code></a>` : `<code>${esc(l.line ?? '')}</code>`}</td>
<td class="wide"><code>${esc(l.path ?? '')}</code></td></tr>`).join('\n')
    const counts = Object.entries(b.counts).map(([k, n]) => `${esc(k)}: ${n.toLocaleString('en-US')}`).join(' · ')
    const body = `<p>${esc(b.actor.name)} · ${esc(at(b.firstTs))} – ${esc(at(b.lastTs))}</p>
<p class="muted">${counts}${b.omittedLines ? ` · ${plural(b.omittedLines, 'earlier line')} not shown` : ''}</p>
<table><thead><tr><th>Time</th><th>Session</th><th>Kind</th><th>Line</th><th class="wide">Page</th></tr></thead><tbody>
${lines}
</tbody></table>`
    return html(layout('Visit', body, true))
  }

  async function session(sid: string): Promise<Response> {
    const d = await o.sessions.sessionDetail(sid)
    if (!d) return html(layout('No such session', '<p>It may have aged out.</p>', true), 404)
    const s = d.session
    const fields = (e: Record<string, unknown>) => Object.entries(e)
      .filter(([k]) => !['t', 'k', 'pid', 'seq', '_received_ms', 'st'].includes(k))
      .map(([k, v]) => `${esc(k)}=<code>${esc(typeof v === 'object' ? JSON.stringify(v) : v)}</code>`).join(' ')
    const rows = d.events.map(e => `<tr><td class="t">${esc(fmtTime(e.t, timeZone, { seconds: true }))}</td><td>${esc(e.k)}</td>
<td>${fields(e)}${typeof e.st === 'string' ? `<pre>${esc(e.st)}</pre>` : ''}</td></tr>`).join('\n')
    const body = `<p>${esc(s.subject_name ?? s.email ?? s.via ?? '')} · <span class="muted">${esc(s.ua ?? '')}</span></p>
<p class="muted">${plural(s.n_events, 'event')} · ${plural(s.n_errors, 'error')} · build <code>${esc(s.build ?? '')}</code></p>
<table><thead><tr><th>Time</th><th>Kind</th><th>Fields</th></tr></thead><tbody>
${rows}
</tbody></table>`
    return html(layout(`Session ${sessionTag(sid)}`, body, true))
  }

  async function errors(url: URL): Promise<string> {
    const days = Math.min(Math.max(Number(url.searchParams.get('days')) || 7, 1), 90)
    const pageNo = Math.max(Number(url.searchParams.get('page')) || 0, 0)
    const since = Math.floor(Date.now() / 1000) - days * 86_400
    const rows = (await sql(`SELECT fp, COUNT(*) AS n, COUNT(DISTINCT burst_id) AS bursts, MAX(ts) AS last,
        (SELECT line FROM activity_events l WHERE l.fp = e.fp ORDER BY l.ts DESC, l.id DESC LIMIT 1) AS line
      FROM activity_events e WHERE fp IS NOT NULL AND ts >= ? GROUP BY fp ORDER BY last DESC, fp LIMIT ? OFFSET ?`,
    since, PAGE_SIZE + 1, pageNo * PAGE_SIZE).all<{ fp: string; n: number; bursts: number; last: number; line: string | null }>()).results
    const page = rows.slice(0, PAGE_SIZE)
    const body = page.map(r => `<tr><td><a href="${esc(`${base}/errors/${encodeURIComponent(r.fp)}`)}"><code>${esc(r.line ?? r.fp)}</code></a></td>
<td>${r.n.toLocaleString('en-US')}</td><td>${r.bursts.toLocaleString('en-US')}</td><td class="t wide">${esc(at(r.last))}</td></tr>`).join('\n')
    const link = (p: number, text: string) => `<a href="${esc(`${base}/errors?days=${days}${p ? `&page=${p}` : ''}`)}">${text}</a>`
    const pager = `<div class="pager">${pageNo ? link(pageNo - 1, 'Newer') : ''}${rows.length > PAGE_SIZE ? link(pageNo + 1, 'Older') : ''}</div>`
    return `<p class="muted">The last ${plural(days, 'day')}: ${[7, 30].filter(d => d !== days).map(d => `<a href="${esc(`${base}/errors?days=${d}`)}">${d} days</a>`).join(' · ')}</p>
${page.length
    ? `<table><thead><tr><th>Error</th><th>Times</th><th>Visits</th><th class="wide">Last</th></tr></thead><tbody>
${body}
</tbody></table>${pager}`
    : '<p class="muted">No errors.</p>'}`
  }

  async function fingerprint(fp: string, url: URL): Promise<Response> {
    const before = parseCursor(url.searchParams.get('before'))
    type Row = { id: string; ts: number; line: string | null; path: string | null; session_id: string | null; burst_id: string; actor_name: string }
    const cols = 'e.id, e.ts, e.line, e.path, e.session_id, b.id AS burst_id, b.actor_name'
    const rows = (await (before
      ? sql(`SELECT ${cols} FROM activity_events e JOIN activity_bursts b ON b.id = e.burst_id
          WHERE e.fp = ? AND b.purging = 0 AND (e.ts, e.id) < (?, ?) ORDER BY e.ts DESC, e.id DESC LIMIT ?`, fp, before.ts, before.id, PAGE_SIZE + 1)
      : sql(`SELECT ${cols} FROM activity_events e JOIN activity_bursts b ON b.id = e.burst_id
          WHERE e.fp = ? AND b.purging = 0 ORDER BY e.ts DESC, e.id DESC LIMIT ?`, fp, PAGE_SIZE + 1)).all<Row>()).results
    const page = rows.slice(0, PAGE_SIZE)
    if (!page.length && !before) return html(layout('No such error', '<p>It may have aged out.</p>', true), 404)
    const body = page.map(r => `<tr><td class="t"><a href="${esc(`${base}/bursts/${encodeURIComponent(r.burst_id)}`)}">${esc(at(r.ts))}</a></td>
<td>${esc(r.actor_name)}</td><td class="wide"><code>${esc(r.path ?? '')}</code></td>
<td>${r.session_id ? `<a href="${esc(`${base}/sessions/${encodeURIComponent(r.session_id)}`)}">${esc(sessionTag(r.session_id))}</a>` : ''}</td></tr>`).join('\n')
    const last = page.at(-1)
    const next = rows.length > PAGE_SIZE && last
      ? `<a href="${esc(`${base}/errors/${encodeURIComponent(fp)}?before=${encodeURIComponent(cursorOf(last.ts, last.id))}`)}">Older</a>`
      : ''
    return html(layout('Error', `<p><code>${esc(page[0]?.line ?? fp)}</code></p>
<table><thead><tr><th>When</th><th>Who</th><th class="wide">Page</th><th>Session</th></tr></thead><tbody>
${body}
</tbody></table><div class="pager">${next}</div>`, true))
  }

  return async function handle(req: Request): Promise<Response | null> {
    const url = new URL(req.url)
    if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) return null
    const rest = url.pathname.slice(base.length).replace(/^\/|\/$/g, '')
    if (rest === 'signout') {
      if (req.method !== 'POST') return html(layout('Sign out', '<p>Use the button.</p>', false), 405)
      if (req.headers.get('origin') !== url.origin) return html(layout('Refused', '<p>This form has to come from this site.</p>', false), 403)
      const headers = new Headers({ location: base, 'cache-control': 'no-store' })
      for (const c of (await o.admin?.signOutCookies?.(req)) ?? []) headers.append('set-cookie', c)
      return new Response(null, { status: 303, headers })
    }
    if (req.method !== 'GET') return html(layout('Not allowed', '', false), 405)
    const admin = await gate(req, url)
    if (admin instanceof Response) return admin
    let m: RegExpExecArray | null
    if (rest === '') return html(layout('Visits', await bursts(url), true))
    if (rest === 'errors') return html(layout('Errors', await errors(url), true))
    if ((m = /^bursts\/([^/]+)$/.exec(rest))) return burst(decodeURIComponent(m[1]!))
    if ((m = /^sessions\/([A-Za-z0-9_-]{6,40})$/.exec(rest))) return session(m[1]!)
    if ((m = /^errors\/([^/]{1,256})$/.exec(rest))) return fingerprint(decodeURIComponent(m[1]!), url)
    return html(layout('Not found', '', true), 404)
  }
}
