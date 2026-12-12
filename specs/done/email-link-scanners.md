# Email sign-in links that survive mail scanners, still one tap

Status: done (2026-12-11). Proposed from 380nwk the same day; [As built](#as-built) records where the implementation differs from the design below.

## Problem

`emailCodeAuth().verifyLink` consumes the pending row on any `GET` and signs in whatever made it. Corporate mail gateways fetch every URL in an incoming message seconds after delivery, so they spend the link (and, since link and code share the row, the code too) before the person sees the email. The person's tap then lands on `next`, signed out, with no message: the link looks broken. The scanner, meanwhile, got a real session for that email.

Seen on 380nwk.org prod, T&C's property manager (mail behind Barracuda), twice:

| Row created (UTC) | Consumed | Consuming request |
|---|---|---|
| 2026-12-08 15:51:16 | 15:51:19 | UA `Mozilla/4.0 (compatible; MSIE 8.0; Windows NT 6.1; WOW64; Trident/4.0; …)`, `cf.asOrganization` "Barracuda Networks, Inc.", Columbus |
| 2026-12-11 20:53:06 | 20:53:08 | same UA, same network |

Each produced an `access_log` `signin` event for the person's email on `/api/auth/email/verify`. Both times the person gave up and used Google One Tap ~40 s later. `PREVIEW_BOTS` already lists Barracuda by UA, but `verifyLink` never consults it, and this scanner's UA doesn't say Barracuda anyway.

## Requirement (owner's call)

Keep the one-tap magic link: no confirmation page with a button for the normal case. The fix must make scanners harmless, not make people work harder.

## Design

Three layers; each alone fixes the observed case, together they cover scanners that run JavaScript.

1. **Bind the link to the browser that asked.** `start` sets a short-lived HttpOnly cookie (`<cookie>_pending`, `Path` = the auth base path, `Max-Age` = `ttlS`) holding a random binder; the row stores its hash (`binder_hash`, new nullable column, migration). A `GET` of the link from a browser presenting the matching binder consumes and signs in immediately, as today. That's the common case: sign-in requested and link opened in the same browser. A scanner never holds the cookie.
2. **Unbound `GET`: don't consume; sign in from the page itself.** A `GET` without the binder (a scanner, another browser, a mail app's in-app browser) returns a small `no-store` HTML page that POSTs the token back (same URL) from script once the page is actually shown (`document.visibilityState === 'visible'`, after the first animation frame) and `navigator.webdriver` is not true. People see "Signing you in…" for a moment and land on `next`, signed in. Fetch-only scanners (like the one above) never POST. `<noscript>` and the webdriver case get a plain *Sign in* button.
3. **Known scanners never consume, even on `POST`.** Refuse to consume (answer as for an unbound `GET`, never a session) when `previewBot(ua)` matches, when the UA is an obsolete engine no person uses (`MSIE`, `Trident/`), or when `cf.asOrganization` matches a configurable list of mail-security networks (default: Barracuda, Proofpoint, Mimecast, Cisco IronPort, Trend Micro, Forcepoint; not Microsoft, whose network also hosts people's cloud PCs). Log these as `link-preview` (with UA and network) instead of `signin`.

Also:
- **A link that can't sign in says why.** Used, expired or unknown → an HTML page ("This sign-in link has expired or was already used"), with *Email me a new link* (prefilled when the row is known) and, if the row is still pending, the code box. No silent redirect.
- **The code stays the fallback**, unchanged: a scanner never reaches `signIn`, so it can't spend the row.
- Single use and the 15-minute TTL stay as they are. Retained mode (`commitEmail`) keeps its atomic consume-on-sign-in; the binder check happens before it.

## As built

All three layers, plus the explanatory page, are in `emailCodeAuth` (`src/core/email-codes.ts`) and `mailScanner` (`src/core/bots.ts`). Where it differs from the design above:

- **Binder.** `start` sets `<gate.cookieName>_pending` (`HttpOnly`, `SameSite=Lax`, `Max-Age` = `ttlS`, `Path` = the link's directory, or `/` for a `__Host-` name) on *every* `sent` answer, admitted or not, so the cookie isn't an allowlist oracle. The row keeps `binderHash` (`pending_auth.binder_hash`, `migrations/0009_pending_auth_binder.sql`). A sign-in by link or code clears it. A second `start` replaces it, so an earlier mail's link opened in that browser gets the page (and still signs in from it).
- **Logged as `preview`, not a new `link-preview` kind.** The existing event (`sessionSub` `e:<email>`, `reason` = which scanner, with the row's UA and network) already flows into the activity feed as a preview and stays out of grant stats (no `grantId`). New `gate.logPreview(req, email, bot)` writes it; the gate also exposes its `previewBots`.
- **A known scanner gets the code page, not the auto-signing page.** A scanner that runs script would otherwise `POST`, be refused, get the page again, and loop. The code page ("This link can't sign in here", the code box for the pending row) is also the way out for a person misjudged as a scanner (an Internet Explorer user, someone at a listed vendor). `mailScanner`'s reasons are the preview agent's name, `obsolete browser` (`MSIE n` / `Trident/`), or `mail-security network`. The observed Barracuda request is `obsolete browser`.
- **Networks** (`MAIL_SCANNER_NETWORKS`, `scannerNetworks` to replace): Barracuda, Proofpoint, Mimecast, IronPort, Trend Micro, Forcepoint. Matched as `/IronPort/i`, not all of Cisco, whose network carries its own staff.
- **Dead link** (spent, expired, unknown, or a retained `email-proof-invalid`): "This sign-in link has expired or was already used", *Email me a new link* (prefilled when the row named an address), which posts to `start`, then shows the code box for the new row. No row is still pending in this case, so the code box appears only after a resend (and on the scanner page).
- **Pages**: status `200`, `no-store`, `noindex`, `Referrer-Policy: no-referrer`, a nonce CSP (`default-src 'none'`, `connect-src`/`form-action 'self'`, `frame-ancestors 'none'`). They post to `start` and `code` beside the link, or `endpoints: { start, code }`, written as paths when on the request's origin (behind a proxy, as under `wrangler dev`, `request.url`'s origin isn't the browser's, and `connect-src 'self'` refused the absolute URL: found by 380nwk on adopting). Mount `verify` for `POST` too (the reference mount and 380nwk's route by path, so they already do).

Verified by:
- **Unit tests** (`test/email-codes.test.ts`, `test/preview-bots.test.ts`), covering the cases below.
- **Real Chrome:** a link requested outside the browser signed in by itself from the page.
- **Headless Chromium** against a local harness, 14 checks:
  - bound: redirects at once;
  - `navigator.webdriver`: the button, nothing spent until clicked;
  - a hidden tab: waits until shown, then signs in;
  - dead link: says so, prefilled; the resend binds the browser and reveals the code box; a wrong code says so; the right one signs in.

## Tests

- Scanner `GET` (the UA and `asOrganization` above): `200` HTML, row unconsumed, no `Set-Cookie` session, `link-preview` logged.
- Unbound person: `GET` → page, row unconsumed; `POST` → signed in, row consumed.
- Bound person: `GET` with the binder cookie → signed in at once, row consumed.
- Scanner `POST` (by `asOrganization`, by obsolete UA, by `previewBot`): refused, row unconsumed.
- Used/expired/unknown link: the explanatory page, no session.
- After a scanner `GET`, the code still verifies.

## Consumer follow-up (380nwk)

Apply `migrations/0009_pending_auth_binder.sql` to 380nwk's D1 **before** deploying the bump (the D1 store reads `binder_hash`; without the column every email sign-in fails), then bump `@open-athena/auth` in 380nwk `www/`. Its `/api/auth/email/*` routing is by path, so `verify` already takes the page's `POST`. Optionally revoke the two sessions minted to Barracuda (they're for the person's email; check whether the retained store can revoke one session without signing the person out elsewhere).

## References

Others use the same layers: Stytch and Descope detect scanner clicks and don't consume or grant a session for them; Okta-style flows complete only in the browser that asked, falling back to a code. Whether Slack does this wasn't confirmed.
- https://stytch.com/docs/consumer-auth/authentication/magic-links/overview.md
- https://docs.descope.com/flows/use-cases/email-scanner
- https://github.com/orgs/supabase/discussions/41618
