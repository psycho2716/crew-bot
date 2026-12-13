-- Supabase Auth: a Crewbot user is linked to their Supabase Auth user on first sign-in (matched by email).
-- The app's own user ids stay as they are, so no data has to be rewritten.
ALTER TABLE users ADD COLUMN IF NOT EXISTS supabase_uid text;
CREATE UNIQUE INDEX IF NOT EXISTS users_supabase_uid ON users (supabase_uid) WHERE supabase_uid IS NOT NULL;
