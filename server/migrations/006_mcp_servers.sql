-- Custom MCP servers the user (or a Bot, with the user's approval) adds. Every Bot of the user can use them.
-- transport 'http': a remote MCP server (Streamable HTTP or SSE) the app server calls at `url`.
-- transport 'stdio': `command` runs on the Bot's own computer behind a stdio → HTTP bridge, never on the app server.
-- Headers can hold tokens, so they are stored encrypted like API keys; values may use $NAME for saved keys.
CREATE TABLE IF NOT EXISTS mcp_servers (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  slug text NOT NULL,
  description text NOT NULL DEFAULT '',
  transport text NOT NULL,
  url text NOT NULL DEFAULT '',
  headers_enc text,
  command text NOT NULL DEFAULT '',
  enabled bigint NOT NULL DEFAULT 1,
  added_by text NOT NULL DEFAULT 'user',
  tools_json text,
  tools_at bigint,
  last_error text NOT NULL DEFAULT '',
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS mcp_servers_user_slug ON mcp_servers(user_id, slug);
