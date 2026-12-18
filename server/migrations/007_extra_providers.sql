-- More AI providers next to the main one in ai_providers (for example free Groq models and a paid xAI key).
-- A model on one of these is written "<slug>::<model id>" wherever a model is stored (tier choices, a Bot's
-- model); a plain model id means the main provider. The slug is set once, from the name, and never changes,
-- so stored model choices keep working. API keys are encrypted like the main provider's.
CREATE TABLE IF NOT EXISTS extra_providers (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  slug text NOT NULL,
  preset text NOT NULL,
  base_url text NOT NULL,
  api text NOT NULL,
  vision bigint NOT NULL DEFAULT 1,
  key_enc text,
  enabled bigint NOT NULL DEFAULT 1,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS extra_providers_user_slug ON extra_providers(user_id, slug);
