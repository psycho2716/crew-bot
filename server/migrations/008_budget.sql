-- Spending guard for paid models.
-- spend_limits: the owner's limits in US dollars. With no row (or enforced = 0) nothing is blocked; costs are
-- still recorded. 0 in a limit means "no paid models" for that period, NULL means no limit.
CREATE TABLE IF NOT EXISTS spend_limits (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enforced bigint NOT NULL DEFAULT 1,
  daily_usd double precision,
  monthly_usd double precision,
  per_turn_usd double precision,
  updated_at bigint NOT NULL
);

-- Prices the owner typed for a model ("slug::model" on an extra provider), in US dollars per million tokens.
-- They override prices from the provider's model list and the built-in table.
CREATE TABLE IF NOT EXISTS model_prices (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  model text NOT NULL,
  input_per_m double precision NOT NULL,
  output_per_m double precision NOT NULL,
  updated_at bigint NOT NULL,
  PRIMARY KEY (user_id, model)
);

-- What each model call cost, in US dollars (0 for free models and when the price is unknown).
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS cost_usd double precision NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS usage_events_user_time ON usage_events(user_id, created_at);
