-- Desktop app sign-in through the system browser: the app starts a login, the signed-in browser approves it,
-- and the app claims a session with the secret only it knows. Rows live for 10 minutes.
CREATE TABLE IF NOT EXISTS desktop_logins (
  code text PRIMARY KEY,
  secret_hash text NOT NULL,
  device text NOT NULL,
  user_id text REFERENCES users(id) ON DELETE CASCADE,
  created_at bigint NOT NULL
);
