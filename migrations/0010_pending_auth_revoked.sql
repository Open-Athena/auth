-- An email sign-in as a row its session re-joins on every request, like a share link's grant: a session minted from a
-- link or code names its `pending_auth` row (when the gate is given `emailSignIns`), and stamping `revoked_at` ends it
-- (`gate.revokeSignIn`, or the person signing out). Null on rows from before this. Apply once.
ALTER TABLE pending_auth ADD COLUMN revoked_at INTEGER;
