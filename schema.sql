CREATE TABLE IF NOT EXISTS shops (
  shop TEXT PRIMARY KEY,
  access_token TEXT NOT NULL,
  scope TEXT,
  installed_at TEXT NOT NULL,
  uninstalled_at TEXT,
  shop_name TEXT,
  currency TEXT,
  domain TEXT
);

CREATE TABLE IF NOT EXISTS settings (
  shop TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  shop TEXT NOT NULL,
  label TEXT,
  secret TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_keys_shop ON api_keys(shop);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  shop TEXT NOT NULL,
  session_id TEXT,
  started_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  messages INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_conv_shop ON conversations(shop, last_at);

CREATE TABLE IF NOT EXISTS rate (
  k TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  shop TEXT,
  type TEXT,
  payload TEXT,
  at TEXT
);
