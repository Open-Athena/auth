-- An email sign-in can carry an app's `ref`, an opaque key into the app's own storage (a staged draft, a queued
-- download), and the page its link lands on (`next`), so the app can finish that action once the address is verified
-- (`gate.consumeRef`). `ref_spent_at`: when the ref was handed to the app, or voided because the sign-in finished in a
-- browser other than the one that asked. Only apps that pass `ref` or `next` to `start` need these columns: the store
-- reads and writes rows without them. Apply once.
ALTER TABLE pending_auth ADD COLUMN ref TEXT;
ALTER TABLE pending_auth ADD COLUMN next TEXT;
ALTER TABLE pending_auth ADD COLUMN ref_spent_at INTEGER;
