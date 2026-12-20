# CP `hccs` → OA: the broker deployable by another org from `wrangler.toml` alone

Status: proposed 2026-12-19, from the `~/c/hccs/auth` session (HCCS's broker, login.hccs.dev).

`hccs` is a peer of OA's branches: a worktree of this repo at `~/c/hccs/auth`, pushed to the public hudcostreets/auth (remote `h`). The two stay in step by cherry-picks both ways (`git cp`), never merges.

## To port: `6e4541f`

It applies on `bf5f9d0` as is, with OA's values in `broker/wrangler.toml`:

- `broker/wrangler.toml` gains `account_id` (OA's, until now hardcoded in `oa-wrangler.sh`) and `[vars] ORG_NAME = "OA"`.
- `broker/scripts/oa-wrangler.sh` unsets an ambient `$CLOUDFLARE_ACCOUNT_ID`, so `account_id` decides. It still reads `$CLOUDFLARE_ADMIN_TOKEN`.
- The broker's pages take the org's name from `ORG_NAME`; with `"OA"` they read as before.
- `broker/package.json` and `oa-client.mjs` reach D1 by its binding (`DB`), not its name.
- `oa-client.mjs` reads the allowed callback domain from `CLIENT_REDIRECT_DOMAIN`, as `/admin` does, instead of its own constant.

Check: root `pnpm typecheck` and `pnpm test`; `pnpm build`, then the broker's typecheck; `scripts/oa-wrangler.sh deploy --dry-run` lists today's bindings plus `ORG_NAME`. `ORG_NAME` and the code that reads it must deploy together, which one `pnpm run deploy` does.

## To port: `ad0e9e1`

The broker home page's tab title says "<org> sign-in" once, not "<org> sign-in · <org> sign-in". login.oa.dev has the same duplicate.

## Not to port: `10d2cde`

HCCS's values in `broker/wrangler.toml`, and the two `broker/test/admin.test.ts` expectations that read that file. This is the intended difference between the branches.

When done, mark the cursor: ``[CP cursor: hccs `ad0e9e1`]``.
