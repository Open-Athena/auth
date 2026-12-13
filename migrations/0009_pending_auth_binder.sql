-- The browser that asked for an email sign-in (`emailCodeAuth`'s `start`): a hash of the random value it was given in a
-- short-lived cookie. A link opened in that browser signs in at once; anywhere else (a mail scanner, another browser)
-- it signs in only from a page the browser actually shows. Null on rows from before this. Apply once.
ALTER TABLE pending_auth ADD COLUMN binder_hash TEXT;
