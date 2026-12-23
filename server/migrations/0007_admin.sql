ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN last_active INTEGER;

-- Codes made by `npm run admin`, which only someone with the Cloudflare account can run.
CREATE TABLE admin_codes (
  code_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
