# Verify to complete: stage an action, finish it once the identity is verified

Status: implemented 2026-12-25 (proposed the same day, from the `~/c/awair` session). Email only; phone sign-in is [phone-verification], not built. What changed from the proposal is in "Changes from the proposal" below.

## Why

Apps want some features open to anyone with a verified email (or phone), not to an allowlist: large downloads, expensive operations, user contributions. The natural flow lets a visitor start without an account: queue the download, write the contribution, then enter an email, click the link, and the action completes. Requiring sign-in up front loses the work in progress and most visitors.

Auth shouldn't know what the actions are. Its job is the boundary: who is this, and have they proven it. The app owns the action, its storage and its semantics. As simple as possible, and no simpler.

## Primitives

Email sign-in by link or code (`emailCodeAuth`, with `pending_auth` rows) already existed, and so did sessions that name their sign-in (`src`, with the gate's `emailSignIns`). This adds a ref and a landing page to sign-in, and one call to the gate.

1. **A ref on sign-in.** `start` takes `{ email, ref?, next? }`. `ref` is an app-chosen opaque string, non-empty and at most 256 UTF-8 bytes (`MAX_REF_BYTES`), that the app uses as a key into its own storage, e.g. a draft ID. Anything else gets `400 { status: 'invalid-ref' }` before any mail is sent. It's stored on the `pending_auth` row; auth never interprets it. No payloads: the app keeps the staged data, so auth doesn't become a queue. `next` (made safe by `safeNext`, else the app's `defaultNext`) is stored on the row too, and wins over the link's own `?next=`.
2. **Where it lands.** The link redirects to the sign-in's `next` with `?signin=<id>` when the row has a ref. After a code, the app's own page already has the id from `start`; `EmailCodeForm` passes it to `onSignedIn(signInId)`, and takes `signInRef` and `next` props for `start` (named `signInRef` because `ref` is React's).
3. **Consume after verification.** `gate.consumeRef(req, signInId)` returns `{ ref }` once, and only if the request's session was minted by that sign-in. The gate's `authenticateResult` now reports the session's sign-in (`signInId`: the cookie's `src`, or the active retained login's `retained_sessions.src`). It spends the ref with a guarded update (`PendingAuthStore.spendRef`, stamping `ref_spent_at`), so repeating it (a reload, a retry) gets null. Otherwise it returns null: another session, a share-link grant, a revoked sign-in, or a ref voided as below.
4. **Only in the browser that asked.** A sign-in finished in a browser other than the one that called `start` verifies the address there, but voids its ref (`spendRef` at redemption, unclaimed). "The browser that asked" is the one holding the binder cookie `start` sets (`<cookie>_pending`, from the mail-scanner work). Without this, anyone could start a sign-in for someone else's address with a ref to their own draft, and that person opening the mail would publish the draft under their address. The code endpoint must be under the link's directory (the binder's path), as the reference mount has it, or a typed code can't show it's that browser.
5. **Before verification.** The app keys staged work to its own cookie. The proposal suggested exporting the gate's `browserSid(req)` for this, but it doesn't fit: before sign-in it's a hash of IP and user agent, and after sign-in it's derived from the new session cookie, so it changes at exactly the boundary this needs to cross. With the binding in point 4, auth already guarantees the ref only comes back to the browser that staged it.

So the flow is:

```
visitor stages a draft            → app stores draft D under its own cookie
visitor enters email, submits     → app: start { email, ref: D, next: '/contribute/done' } (binder set in this browser)
visitor clicks link / enters code → session minted (src = sign-in S) → redirect /contribute/done?signin=S
app: consumeRef(req, S) → { ref: D } → publish D as the verified email's contribution
```

## Policy

Apps express "any verified identity" with the existing `anyEmailPolicy` and a scope (e.g. `verified`) on routes that need it. Combined with an open broker (`specs/open-broker.md`, on the `rac` branch in `~/c/rac/auth`), Google sign-in and email sign-in both yield that scope; phone sign-in ([phone-verification]) would add a `phone:` subject that apps opt into separately.

## Abuse

Staging sends email, so it's an email-bombing and cost vector. The existing per-address and per-IP send limits apply; apps doing anonymous staging should put Turnstile in front of the start call. Refs can only be redeemed within their sign-in's link/code TTL, and claimed while the session it minted lasts; the app sweeps unclaimed drafts on its own schedule.

## Storage

`migrations/0012_pending_auth_ref.sql` adds `pending_auth.ref`, `next` and `ref_spent_at`. Only apps that pass `ref` or `next` need it: the D1 store now reads rows with `SELECT *` and writes the two columns only when a sign-in has them, so a database without 0012 keeps signing in.

## Changes from the proposal

- The ref goes only to the browser that asked (point 4); the proposal let any session minted by the sign-in claim it.
- `browserSid` isn't exported (point 5).
- A browser keeps its binder across the sign-ins it asks for, and signing in no longer clears it (it lapses 15 minutes after the last `start`). Otherwise a visitor who staged two actions would lose the second: the first sign-in cleared the binder, so the second link no longer looked like the asking browser. A side effect: a second account's link, opened in that browser, now signs in at once instead of showing the confirm page.
- `next` is stored per sign-in; before this an app's `linkFor` fixed one landing page for every link.

## Acceptance

All in `test/verified-actions.test.ts`, over the real D1 schema:

- Start with a ref, redeem the link (or the code) in the browser that asked: `consumeRef` returns the ref once, then null.
- A different session (another browser, another sign-in, a share-link grant) gets null for that sign-in.
- The link opened, or the code typed, in another browser: signed in there, ref voided, null everywhere.
- Revoking the sign-in before consumption makes `consumeRef` return null.
- A ref longer than the limit (or empty, or not a string) is refused at start.
- Two staged sign-ins for one email, in one browser, consume independently.
- Retained mode: the active login made by the sign-in can claim it.
- A database without 0012 still signs in.

Disabling the voiding fails the two other-browser tests; regenerating the binder on every `start` fails the two-sign-in test.

[phone-verification]: ../phone-verification.md
