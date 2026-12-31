# `__Host-` cookie names by default on https

From the `hccs.dev` session, 2026-12-31.

**Status: done** (2026-12-31). What changed from the plan below:
- **`readCookie`, `sessionCookie` and `clearCookie` resolve names themselves** (`cookieWireName`). OA's consumers call all three with base names: disky's site, fleet and pages-kit do, beside its own opt-in `AUTH_HOST_COOKIES` scheme. Resolving inside the helpers keeps code like that consistent with the library without changes. `hostPrefix: false` on all three takes a name exactly, for a cookie of the app's own.
- **The rule is "prefix if `Secure`" (on a read: if the request is https), and a `__Host-` cookie is always `Path=/`.** `sessionCookie` forces `Path=/` for a `__Host-` name, so the binder still passes its link directory and gets it only on http. The plan's "prefix iff `Secure` and `Path=/`" couldn't be matched on a read, which can't see the path.
- **No `hostPrefix: false` on `createGate` or the adapters**: no consumer needs one.
- **Leftover bare cookies are expired**, host-only, by the gate's sign-in, redemption and sign-out over https: the session cookie, and a retained login's handle.
- The provider's consent cookie is named per request (`isSecureRequest`), not from the issuer's protocol. The broker passes plain `oa_login`.
- Tests: `test/host-prefix.test.ts` (every cookie on the way to a sign-in, https and http; a `__Host-` `cookieName` as is; a bare-named session signs no one in; leftovers), `test/session.test.ts` (the helpers), `test/oidc.test.ts` (a nonce only under the bare name fails), `test/oa-login.test.ts` (`clearedOnSignIn` and `rememberedAccount` with base names).
- Checked in headless Chromium against the demo over local https (`wrangler pages dev dist --local-protocol https`):
  - Share-link and emailed-link sign-ins set only `__Host-` cookies (`Secure`, `Path=/`, host-only), apart from the demo's own outbox cookie.
  - The binder is `__Host-oa_demo_view_pending` with `Path=/`, and the link signs in at once in the browser that asked.
  - A second browser holding the same values under bare names gets the wall.

## Context

Every cookie the library sets is host-only (no `Domain`), but by default under a bare name: `oa_auth`, `oa_oidc`, `oa_login_nonce`, and so on. A sibling subdomain of the same registrable domain can set a cookie with the same name and `Domain=<registrable domain>`, and the browser then sends it to the app as well ("cookie tossing"). `readCookie` returns the first match, and a sibling can get its cookie ordered first by giving it a longer `Path`.

What a tossed cookie can do:

- **A planted session cookie** (a valid session of the attacker's own, from their sign-in or a share link) signs the victim into the attacker's account (login CSRF / session fixation).
- **A planted nonce/state cookie** (`oa_oidc`, `oa_login_nonce`) lets an attacker finish their own OIDC flow in the victim's browser, with the same result. These cookies exist to bind a callback to the browser that started it; tossing defeats that.
- **A junk value** signs someone out or breaks sign-in (a nuisance).

A `__Host-` name stops all of these: browsers accept a `__Host-` cookie only if it's `Secure`, has `Path=/` and has no `Domain`, so a sibling can't set one for another host.

This is real for HCCS today. `hccs.dev` hosts:

- `login.hccs.dev`: the broker, already `__Host-oa_login`.
- `funds.hccs.dev`: board and staff only, with donor and bank data; cookie `hccs_funds`.
- `odo.hccs.dev`: the transcript hub; default `oa_auth`.
- `edit.hccs.dev`: the make-it-so controller; default `oa_auth`.
- Data sites and the link tree.

All of them run reviewed code, so the risk is low now. It grows as orgs add hosts to a domain, some written by agents.

The library already does this in places, by hand:

- The broker passes `__Host-oa_login` on https (`broker/src/index.ts:88`).
- The provider's consent cookie is `__Host-oa_preview_ok` on https (`src/provider/routes.ts:325`).
- `src/core/email-codes.ts:276` switches the binder to `Path=/` when the gate's name starts with `__Host-`.
- `specs/cross-service-sso.md` lists sibling-domain cookie injection among its security tests.

A consumer who doesn't opt in gets bare names. This spec makes `__Host-` the default instead of a per-consumer chore.

## Requirements

- **Every cookie, on https.** Every cookie the library sets and reads goes by `__Host-<name>` on https. That covers:
  - the gate's session cookie;
  - the email binder (`<name>_pending`);
  - the retained-session handle (`<name>_rs`);
  - the OIDC nonce and account-hint cookies (`oa_oidc`, `oa_google_hint`, `<hint>_accounts`);
  - oa-login's nonce, hint, who and skip cookies (`oa_login_nonce`, `oa_login_hint`, `oa_login_who`, `oa_sso_skip`);
  - the provider's consent cookie.

  On plain http (local dev), keep the bare names: `__Host-` requires `Secure`.
- **Base names stay the interface.** Consumers keep passing base names (`cookieName: 'hccs_funds'`). Exported helpers that take a cookie name resolve it the same way, so adopting this is a version bump and nothing more. These include `clearedOnSignIn(request, sessionCookieName, …)` (funds passes its base name), `rememberedAccount`, and the `nonceCookieName` / `accountHintCookie` options. A name that already starts with `__Host-` or `__Secure-` is used as is, so the broker keeps working; afterward it can pass plain `oa_login`.
- **No fallback to the bare name on https.** Reading `oa_auth` when `__Host-oa_auth` is absent is exactly the cookie a sibling would plant. So each app signs everyone out once when it adopts this release; say so in the release notes and README. Optionally, when a request carries a leftover bare-named cookie of the library's, expire it (a host-only clear) on that response, so it doesn't linger until its `Max-Age`.
- **`Path=/` for every prefixed cookie** (required by `__Host-`). The binder's link-directory path then applies only on http.
- **An opt-out** (e.g. `hostPrefix: false` on `createGate` and the adapters), only if a consumer needs one: for example, another service on the same host reads the session by its bare name, as `session.ts`'s header anticipates ("a shared codec can read any app's session").

## Implementation notes

- **Decide in one place.** Put the rule in `src/core/session.ts`: prefix if and only if the cookie is `Secure` and `Path=/` (as built: prefix if `Secure`, and a `__Host-` cookie is always `Path=/`; see Status). Set and read must agree, so tie both to the request (`isSecureRequest(req)`), as `Secure` already is. Watch callers of `sessionCookie` / `clearCookie` that omit `secure` (it defaults to true): today they set `Secure` even on http, so they'd get a prefixed name that an http read wouldn't look for.
- **`readCookie` itself, or a new reader?** Making `readCookie` resolve the name is simplest for callers, but it changes an exported function's meaning; the alternative is a raw `readCookie` plus a resolving reader. No HCCS, make-it-so or EPC code calls `readCookie`, `sessionCookie`, `clearCookie` or `isSecureRequest` directly. Checked 2026-12-31 in `~/c/hccs/funds/functions`, `~/c/hccs/odo/worker`, `~/c/rac/make-it-so/src` and `~/c/epc/www`; check OA's consumers before deciding.
- `gate.cookieName` is how `email-codes.ts` names the binder. Keep exposing the base name, and resolve it per request.
- Then drop the by-hand prefixes (broker, provider consent cookie) and the `startsWith('__Host-')` branch in `email-codes.ts`, in favor of the shared rule.
- **Tests:**
  - On an https request, every `Set-Cookie` from the gate, email codes, the OIDC and oa-login adapters and the provider is `__Host-…` with `Secure`, `Path=/` and no `Domain`. On http, the names are bare.
  - On https, a request carrying only a valid bare-named session is signed out.
  - A name passed in with `__Host-` isn't prefixed twice.
  - `clearedOnSignIn` given a base name detects a minted `__Host-` session.
  - An OIDC callback whose nonce arrives only under the bare name fails.
- **Peer branches:** `hccs` (login.hccs.dev) and `rac` (auth.rbw.sh) get this through the usual adapted CPs.

## Adopting it: tell these sessions when it lands

- **`~/c/hccs/funds`** (pins `github:Open-Athena/auth#4309b306…`): bump it. `hccs_funds` becomes `__Host-hccs_funds`, and board and staff sign in once more.
- **`~/c/rac/make-it-so`**: bump it. Its `specs/session-cookie-host-prefix.md` waits on this.
- **`~/c/hccs/odo`** (odo.hccs.dev) and OA's consumers on oa.dev: bump at their own pace.

## Acceptance

- After funds or make-it-so bumps, on its https deployment:
  - Signing in sets `__Host-<name>=…; HttpOnly; Secure; SameSite=Lax; Path=/`, with no `Domain`, and the nonce and binder cookies set along the way are `__Host-` too.
  - Signing out clears it.
- Local dev over http still signs in, with bare names.
- A sibling subdomain that runs `document.cookie = '<name>=x; Domain=hccs.dev; Path=/; Secure'`, for the session or a nonce cookie, changes nothing on the app: signed-in stays signed in, signed-out stays signed out, and an in-flight sign-in still completes.
- The test suite covers the cases in Implementation notes.
