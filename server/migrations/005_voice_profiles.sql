-- Voice ID: the account owner's voiceprint, so the primary Bot can tell whether a spoken request
-- (dictation, a voice call, a Telegram voice note) comes from the owner. The embedding is a speaker
-- embedding (biometric data), stored encrypted like API keys; deleting it is one click in Settings.
CREATE TABLE IF NOT EXISTS voice_profiles (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  embedding_enc text NOT NULL,
  model text NOT NULL,
  samples bigint NOT NULL,
  consistency double precision NOT NULL,
  threshold double precision NOT NULL,
  enrolled_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  PRIMARY KEY (user_id)
);
