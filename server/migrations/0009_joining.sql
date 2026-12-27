CREATE TABLE settings (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 'open': anyone who knows the address can join. 'closed': people need an invite.
-- New servers start closed. Servers already in use stay open until an admin closes them.
INSERT INTO settings SELECT 'joining', CASE WHEN EXISTS (SELECT 1 FROM users) THEN 'open' ELSE 'closed' END;
