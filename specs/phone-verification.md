# Phone verification: SMS codes as a sign-in, behind a provider adapter

Status: proposed 2026-12-25, from the `~/c/awair` session. Not scheduled; depends on nothing else.

## Why

Some visitors won't sign in with Google or an email address but will verify a phone number, e.g. for anonymous registration or to complete a staged action ([verified-actions]). A verified phone is a distinct identity kind: subject `phone:+<E.164>`. Apps opt into it by policy; it never satisfies an email policy.

## Shape

- **Sign-in like email codes:** `phoneCodeAuth({ verifier, … })` mirrors `emailCodeAuth` with `start` and `check` endpoints, a `pending_auth` row (so the sign-in is revocable and carries an optional `ref`), and a session whose `src` names it.
- **Provider adapter:**
  ```ts
  interface PhoneVerifier {
    start(e164: string, opts: { channel: 'sms' | 'whatsapp' | 'voice'; ip?: string }): Promise<{ id: string } | { blocked: string }>
    check(id: string, code: string): Promise<'approved' | 'pending' | 'denied'>
  }
  ```
  Use the providers' verification APIs, where the provider generates, sends and checks the code. That avoids storing codes, and it avoids registering our own US 10DLC sender (verification APIs send from pre-registered senders). Plain `fetch`, so it runs on Workers.
- **First adapter:** Twilio Verify is the best-documented. Prelude is cheaper and screens every request for fraud before sending. Plivo charges only per message. Firebase phone auth is the cheapest but brings Google's client SDK and its own identity layer. Pick on current pricing and fraud tooling when building; check the vendors' own pricing pages, since the comparisons found (2026-12) were mostly written by competitors. Indicative US list prices: Twilio Verify ≈ $0.05 per successful verification plus about $0.008 per SMS; Prelude ≈ €0.032 per verification plus message costs.

## Abuse

Anonymous SMS verification is the classic SMS-pumping (toll fraud) target, and the cost lands on us. The defaults must be safe:

- A country allowlist (default `US,CA`). Numbers parsed and normalized to E.164 before anything is sent.
- Turnstile required on `start`.
- Rate limits per IP, per number and per number prefix, plus a daily spend cap that disables `start` and alerts.
- The provider's fraud screening switched on (Twilio Fraud Guard, Prelude's pre-send check).

## Privacy

Store the E.164 number for display to its owner and admins, plus an HMAC of it for lookup and rate limiting. Logs and audit rows carry only the HMAC.

## Acceptance

- Start then correct code: session with subject `phone:+1…`; wrong code: `denied`, and the attempt counts against limits.
- A number outside the allowlist, a missing Turnstile token, or an exceeded limit: refused before any provider call.
- An email-only app policy refuses a phone session.
- Spend cap reached: `start` refuses and an alert fires.

[verified-actions]: done/verified-actions.md
