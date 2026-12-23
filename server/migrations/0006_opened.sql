-- Links each person has opened. Anything without a row here is tagged "New" for them.
CREATE TABLE opened (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bookmark_id INTEGER NOT NULL REFERENCES bookmarks(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, bookmark_id)
);
CREATE INDEX opened_bookmark ON opened(bookmark_id);
