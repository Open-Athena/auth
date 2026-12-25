# Verify to complete: stage an action, finish it once the identity is verified

Status: proposed 2026-12-25, from the `~/c/awair` session.

## Why

Apps want some features open to anyone with a verified email (or phone), not to an allowlist: large downloads, expensive operations, user contributions. The natural flow lets a visitor start without an account: queue the download, write the contribution, then enter an email, click the link, and the action completes. Requiring sign-in up front loses the work in progress and most visitors.

Auth shouldn't know what the actions are. Its job is the boundary: who is this, and have they proven it. The app owns the action, its storage and its semantics. As simple as possible, and no simpler.

## Primitives

Most of this exists already: email sign-in by link or code (`emailCodeAuth`, with `pending_auth` rows), and a per-browser ID (`browserSid`). The proposal adds one thing to sign-in and one call to the gate.

1. **A ref on sign-in.** Starting an email (or phone) sign-in may carry an app-chosen `ref`: an opaque string (bounded length, say 256 bytes) that the app uses as a key into its own storage, e.g. a draft ID. It's stored on the `pending_auth` row. Auth never interprets it. No payloads: the app keeps the staged data, so auth doesn't become a queue.
2. **Consume after verification.** `gate.consumeRef(req, signInId)` returns `{ ref }` once, and only if the request's session was minted by that sign-in (the session's `src` claim already names it). Otherwise it returns null. It marks the row consumed, so repeating it (a reload, a retry) can't redo the action.
3. **Where it lands.** The link or code redemption redirects to the sign-in's safe local `next` with `?signin=<id>`; the app's page or endpoint calls `consumeRef` and completes the action.
4. **Before verification.** The app keys staged work to `browserSid(req)` (exported for this) or to its own cookie. Auth offers no anonymous session object: the browser ID covers "same visitor", and verification is the only upgrade.

So the flow is:

```
visitor stages a draft          → app stores draft D under browserSid
visitor enters email, submits   → app: emailCodeAuth start { email, ref: D, next: '/contribute/done' }
visitor clicks link / enters code → session minted (src = sign-in S) → redirect /contribute/done?signin=S
app: consumeRef(req, S) → { ref: D } → publish D as the verified email's contribution
```

## Policy

Apps express "any verified identity" with the existing `anyEmailPolicy` and a scope (e.g. `verified`) on routes that need it. Combined with an [open broker], Google sign-in and email sign-in both yield that scope; phone sign-in ([phone-verification]) would add a `phone:` subject that apps opt into separately.

## Abuse

Staging sends email, so it's an email-bombing and cost vector. The existing per-address and per-IP send limits apply; apps doing anonymous staging should put Turnstile in front of the start call. Refs expire with their sign-in (the existing link/code TTL); the app sweeps unclaimed drafts on its own schedule.

## Acceptance

- Start with a ref, redeem the link: `consumeRef` returns the ref once, then null.
- A different session (another browser, another sign-in, a share-link grant) gets null for that sign-in.
- Revoking the sign-in before consumption makes `consumeRef` return null.
- A ref longer than the limit is refused at start.
- Two staged sign-ins for one email consume independently.

[open broker]: open-broker.md
[phone-verification]: phone-verification.md
