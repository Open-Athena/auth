# Email sign-in links that survive mail scanners, still one tap

Status: proposed (from 380nwk, 2026-12-11). Not started.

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

## Tests

- Scanner `GET` (the UA and `asOrganization` above): `200` HTML, row unconsumed, no `Set-Cookie` session, `link-preview` logged.
- Unbound person: `GET` → page, row unconsumed; `POST` → signed in, row consumed.
- Bound person: `GET` with the binder cookie → signed in at once, row consumed.
- Scanner `POST` (by `asOrganization`, by obsolete UA, by `previewBot`): refused, row unconsumed.
- Used/expired/unknown link: the explanatory page, no session.
- After a scanner `GET`, the code still verifies.

## Consumer follow-up (380nwk)

Bump `@open-athena/auth` in 380nwk `www/`. Optionally revoke the two sessions minted to Barracuda (they're for the person's email; check whether the retained store can revoke one session without signing the person out elsewhere).

## References

Others use the same layers: Stytch and Descope detect scanner clicks and don't consume or grant a session for them; Okta-style flows complete only in the browser that asked, falling back to a code. Whether Slack does this wasn't confirmed.
- https://stytch.com/docs/consumer-auth/authentication/magic-links/overview.md
- https://docs.descope.com/flows/use-cases/email-scanner
- https://github.com/orgs/supabase/discussions/41618
