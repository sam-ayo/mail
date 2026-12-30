-- The mail of each demo account. Two app containers serve the site, so a change
-- that one of them kept in memory did not show in the other one, and a deploy
-- lost it. The mailbox is JSON in a TEXT column, because JSONB refuses the NUL
-- characters that an email can have.
CREATE TABLE demo_mailboxes (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  mailbox TEXT NOT NULL
);
