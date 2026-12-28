# Public-Site Telemetry

`@open-athena/auth/public-site` gives a site with no sign-in its visitors' page loads and client errors: kept in the site's own D1, posted to Slack as one thread per visit, and readable on admin pages that only the org's admins can open (signed in through the org's broker). It is the [session log](../README.md#session-log) and the [activity feed](activity-adoption.md) with a public site's defaults, so a site adopts it with one server mount and one client call.

What it does, by default:

- **Logs every visitor**, with no switch to flip (an admin can still turn it off). Visitors are anonymous. A visitor's id is an HMAC of the UTC day, IP address and user agent, keyed by the site's secret, so one visitor's tabs group into one visit for the day. The browser stores nothing, and the address is never stored. A visitor's name is coarse: `visitor · Jersey City, NJ · Chrome/macOS`.
- **Fingerprints errors and caps them across visits.** One error, after asset hashes, line:column positions, ids and query strings are stripped, is posted in full in at most 10 visits per 24 hours. Past that, its line says `(also in N other visits in 24 h)`, linked to all of them.
- **Keeps Slack's rate in check.** It sends at most 10 posts or edits a minute; the rest wait for the next minute. When more than 30 visits are waiting (a bot crawl, an outage), one notice replaces them, linking to the admin pages.
- **Limits ingest per client**: 30 batches a minute per visitor, counted in D1 (or by a Workers rate-limiting binding); past that, 429.
- **Keeps 30 days**, purged by the cron.
- **Never takes the site down.** A missing secret, token or channel turns off what it affects: with no Slack token, visits are kept but not posted. Each problem is logged once per isolate and shown on the admin pages. A failure on a telemetry path is a 500 there; every other path is the site's.

## Adopting

**1. The site's own D1 database.** The site creates it, binds it and owns its data; this package ships only its schema, the combined migrations (the session-log and activity tracks plus the rate table, in one directory):

```toml
# wrangler.toml
[[d1_databases]]
binding = "DB"
database_name = "<site>-telemetry"
database_id = "<from `wrangler d1 create <site>-telemetry`>"
migrations_dir = "node_modules/@open-athena/auth/migrations/public-site"

[triggers]
crons = ["*/5 * * * *"]

[assets]
# The SPA fallback would otherwise answer these with index.html.
run_worker_first = ["/api/*", "/admin/*", "/auth/*"]
```

```bash
wrangler d1 migrations apply DB --remote
```

**2. A client at the broker**, for the admin pages' sign-in, and the secrets:

```bash
oa-client.mjs create <site>-telemetry --name '<Site> telemetry' --callback https://<site>/auth/oa/callback | wrangler secret put OA_LOGIN_CLIENT_SECRET
openssl rand -base64 32 | wrangler secret put TELEMETRY_SECRET      # the visitor hash's key
openssl rand -base64 32 | wrangler secret put ADMIN_SESSION_SECRET  # the admin session cookie's
wrangler secret put SLACK_BOT_TOKEN                                 # a bot with chat:write in the channel
```

The visitor secret must be at least 16 characters (32 random bytes, as above, is plenty); shorter or unset, nothing is logged. The Slack channel is a `[vars]` entry (`TELEMETRY_CHANNEL`). Point it at a private channel: visits name places and browsers.

Until each secret is set, what it gates is off and the admin pages' banner says which: no `TELEMETRY_SECRET`, no logging; no `SLACK_BOT_TOKEN`, visits kept but not posted; no `OA_LOGIN_CLIENT_SECRET` or `ADMIN_SESSION_SECRET`, no admin sign-in. So the Worker can deploy before they're all set.

**3. The Worker:**

```ts
import { brokerAdmin, publicSiteTelemetry } from '@open-athena/auth/public-site'

const telemetry = (env: Env) => publicSiteTelemetry({
  db: env.DB,
  origin: 'https://<site>',
  secret: env.TELEMETRY_SECRET,
  slack: { token: env.SLACK_BOT_TOKEN, channel: env.TELEMETRY_CHANNEL },
  admin: brokerAdmin({
    issuer: 'https://login.<org>',
    clientId: '<site>-telemetry',
    clientSecret: env.OA_LOGIN_CLIENT_SECRET,
    secret: env.ADMIN_SESSION_SECRET,
    emails: ['<admin>@<org>'],
    home: '/admin/telemetry',
  }),
})

export default {
  async fetch(req, env, ctx) {
    return (await telemetry(env).fetch(req, ctx)) ?? env.ASSETS.fetch(req)
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(telemetry(env).scheduled())
  },
} satisfies ExportedHandler<Env>
```

**4. The client**, as early as possible in the entry module (React 19's root error options log render errors with their component stack, once):

```ts
import { bootSessionLog, rootErrorHandlers } from '@open-athena/auth/session-log/client'

void bootSessionLog({ build: import.meta.env.VITE_BUILD })
createRoot(document.getElementById('root')!, rootErrorHandlers()).render(<App />)
```

The admin pages are at `/admin/telemetry`: visits, each visit's lines and sessions, each session's event timeline, and errors grouped by fingerprint.

## Options

| Option | Default | |
|---|---|---|
| `timeZone` | `America/New_York` | times in Slack and on the admin pages |
| `retainDays` | 30 | |
| `caps` | `{ perFingerprint: 10, windowS: 86400 }` | `kinds`: a per-kind limit |
| `ceiling` | `{ perMinute: 10, backlog: 30 }` | Slack sends a minute; waiting visits past which one notice replaces them |
| `throttle` | `{ perMinute: 30 }` | or a Workers rate-limiting binding |
| `appEvents` | none | the site's own `slog()` events, as `sessionLogRoutes` takes them |
| `paths` | `/api/session-log`, `/api/activity`, `/admin/telemetry` | |

`origin` names the site in Slack links, burst ids and error fingerprints, whatever the request's own origin (`http://` under `wrangler dev`).

`brokerAdmin` signs admins in through the broker's start and callback routes (`/auth/oa`, `/auth/oa/callback`) on the admin pages only; the rest of the site stays sign-in-free. Anyone the broker signs in who isn't in `emails` is refused. For other admin access, pass any `AdminAccess` (`requireAdmin`, and optionally `viewer`, `signInUrl`, `signOutCookies` and `fetch`).
