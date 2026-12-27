-- Short-lived tokens for upstream services (OneMap search), so every isolate can reuse one login.
-- Server only: no route reads this table out. Passwords are never stored here.
CREATE TABLE service_tokens (
  name       TEXT PRIMARY KEY,
  token      TEXT NOT NULL,
  expires_at INTEGER NOT NULL -- UNIX milliseconds
);
