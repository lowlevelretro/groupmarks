-- Archiving is personal: it hides a bookmark for one user on all their browsers.
CREATE TABLE archived (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bookmark_id INTEGER NOT NULL REFERENCES bookmarks(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, bookmark_id)
);
CREATE INDEX archived_bookmark ON archived(bookmark_id);
