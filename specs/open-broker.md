# Open broker: any verified email, several callback domains

Status: proposed 2026-12-25, from the `~/c/awair` session. First deployment: RAC's broker at `auth.rbw.sh`. Changes 1 and 2 are implemented (`broker/src/domains.ts`; first on branch `rac`, then adapted for OA so that open mode takes an explicit `*`); 3 is per-org operations.

## Why

`broker/` assumes one organization: Google sign-in is restricted to `WORKSPACE_DOMAIN` (the `hd` parameter and claim, `domainPolicy`), and callbacks to one `CLIENT_REDIRECT_DOMAIN`. That fits OA and HCCS, whose users are staff.

A personal fleet is different. Ryan's sites (rbw.sh, air.rbw.sh, watchy.rbw.sh, disk.rbw.sh, r2.rbw.sh, more to come) want sign-in from anyone with a verified email: friends and family, people requesting access to a gated view, users of verified-only features (large downloads, expensive operations, contributions; see [verified-actions]). Today each such site needs its own Google OAuth client, which [`oauth-client-iac`] established can't be created by API. A broker turns that into one manual console step per org, then `oa-client.mjs create … | wrangler secret put` per app, and gives zero-click sign-in across the fleet.

Nothing in the protocol blocks this. The broker already works across registrable domains with top-level redirects (no third-party cookies); the only blockers are the two single-value settings above.

## Changes

1. **Open admission.** `WORKSPACE_DOMAIN = "*"` means "any Google account whose `email_verified` is true": no `hd` parameter or `hd` claim check, and `anyEmailPolicy` in place of `domainPolicy`. Unset or blank is refused (every request fails, as before this change), not read as open: otherwise a dropped or misspelled line would silently open a Workspace's broker to every Google account, as `member`, and any app that takes the broker's word for membership would admit them. The broker still asserts identity only; every app keeps applying its own policy (allowlist, request-access, verified-only scopes). This is the trust boundary [cross-service-sso] already draws ("authentication at OA is not automatic authorization"), and it's why the open mode is safe for a fleet whose apps all authorize. OA's and HCCS's brokers keep `WORKSPACE_DOMAIN` set; nothing changes for them.
   - The pages' copy changes accordingly ("Sign in with Google", no "only <domain> accounts" refusal).
   - Later, optionally: email-code sign-in at the broker (the library's `emailCodeAuth`) for people without a Google account, and phone ([phone-verification]).
2. **Several callback domains.** `CLIENT_REDIRECT_DOMAIN` takes a comma-separated list, as `ADMIN_EMAILS` and `PREVIEW_HOST_SUFFIXES` do, read by `/admin`, the management API and `oa-client.mjs` (the code already passed a list internally). One variable rather than a plural with a fallback; existing single-domain configs are unchanged.
3. **Host naming: `auth.<domain>` for new brokers.** Existing brokers can move with no flag day:
   - Add the new host as a second custom domain on the same Worker, and the new callback to its Google client. The issuer is the request's origin, so both hosts answer, each with its own issuer, and the client registry (D1) is shared.
   - Move apps one at a time by switching `OA_LOGIN_ISSUER`. Each visitor signs in once more on the new host (the broker cookie is host-only).
   - Once no app uses the old host, 308 it to the new one, or drop it. Not before: app backends posting to `/oidc/token` often don't follow redirects.
   - OA: `auth.oa.dev` is the library's public demo, so the demo has to move first (e.g. `demo.auth.oa.dev`). HCCS: one app (odo); cheap. Decide per org.

## RAC deployment

Mirrors HCCS's (`~/c/hccs/auth`, branch `hccs`, a peer of OA's branches kept in step by cherry-picks):

- Worktree `~/c/rac/auth`, branch `rac`, pushed to a runsascoded repo (public, like hudcostreets/auth, or private: Ryan's call).
- `broker/wrangler.toml`: name `rac-auth`, RAC's Cloudflare account, route `auth.rbw.sh` (custom domain), D1 `rac-auth`; vars `ORG_NAME = "rbw.sh"`, `WORKSPACE_DOMAIN = "*"`, `ADMIN_EMAILS = "ryan@runsascoded.com"`, `CLIENT_REDIRECT_DOMAIN = "rbw.sh,runsascoded.com"`.
- Google client "RAC Auth (auth.rbw.sh)" in GCP project `runsascoded`, redirect `https://auth.rbw.sh/auth/google/callback`. The consent screen must be **External** and **In production**: "Testing" status admits only listed test users, with 7-day grants. `openid email profile` are non-sensitive scopes, so publishing needs no Google verification review.
- First clients, in order: air.rbw.sh (awair; its worker gate currently signs in with Google directly, so it switches to the broker relying-party routes), disk.rbw.sh and r2.rbw.sh (disky, already an oa/auth app with the OA-broker cookies), watchy.rbw.sh, rbw.sh.

## Acceptance

- Open mode (`*`): a gmail.com account signs in at the broker and reaches an app; an app whose policy doesn't admit that email refuses it locally (so broker identity alone grants nothing). `email_verified: false` is refused at the broker.
- Workspace mode unchanged: OA's and HCCS's admin tests pass with their configs.
- Unset or blank `WORKSPACE_DOMAIN`: the broker serves nothing (`broker/test/domains.test.ts`).
- Zero click: signed in at app A, app B on another registrable domain (`*.rbw.sh` → `runsascoded.com`) signs in with no page shown.
- Callbacks outside every listed domain are refused by `/admin`, the management API and the CLI.
- Host move: during the dual-host period an app on the old issuer and one on the new both sign in; after the switch, the old host's 308 doesn't break any app.

[`oauth-client-iac`]: done/oauth-client-iac.md
[cross-service-sso]: cross-service-sso.md
[verified-actions]: done/verified-actions.md
[phone-verification]: phone-verification.md
