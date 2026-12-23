-- Remembers retired keys, so a browser still using one can be told why it was signed out.
CREATE TABLE replaced_keys (
  key_hash TEXT PRIMARY KEY,
  replaced_at INTEGER NOT NULL
);
