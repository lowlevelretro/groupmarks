CREATE TABLE likes (
  bookmark_id INTEGER NOT NULL REFERENCES bookmarks(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (bookmark_id, user_id)
);

ALTER TABLE comments ADD COLUMN edited_at INTEGER;
