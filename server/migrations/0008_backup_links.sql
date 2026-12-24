-- One-time links for downloading a backup, because a plain download can't carry a key.
CREATE TABLE backup_links (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
