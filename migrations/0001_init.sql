CREATE TABLE IF NOT EXISTS results (
  url             TEXT PRIMARY KEY,
  checked_at      TEXT NOT NULL,
  verdict         TEXT NOT NULL,
  detail          TEXT,
  http_status     INTEGER,
  final_url       TEXT,
  final_domain    TEXT,
  redirect_count  INTEGER NOT NULL DEFAULT 0,
  chain           TEXT,
  https_ok        INTEGER,
  https_final_url TEXT,
  suggested_url   TEXT,
  title           TEXT,
  nameservers     TEXT
);
CREATE INDEX IF NOT EXISTS results_checked_at ON results (checked_at);
CREATE INDEX IF NOT EXISTS results_verdict ON results (verdict);
