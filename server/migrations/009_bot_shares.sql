-- Share links for Bots. One link per shared Bot; anyone signed in who opens it can add their own copy of the
-- Bot (its look, role, instructions, settings and skills). The copy is made from the Bot as it is when added.
-- Deleting the row stops sharing; deleting the Bot or its owner removes the link.
CREATE TABLE IF NOT EXISTS bot_shares (
  token text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id text NOT NULL UNIQUE REFERENCES bots(id) ON DELETE CASCADE,
  created_at bigint NOT NULL
);
