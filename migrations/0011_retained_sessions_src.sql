-- A retained login from an email sign-in names it, as a single-session cookie's `src` claim does: the gate re-joins
-- that `pending_auth` row on every request (when it's given `emailSignIns`), so revoking the sign-in ends the login.
-- Null for share-link logins, logins from before this, and gates that don't keep sign-ins. Apply once.
ALTER TABLE retained_sessions ADD COLUMN src TEXT;
