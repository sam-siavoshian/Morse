CREATE TABLE entries (
  app_id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  text TEXT NOT NULL,
  archived_at INTEGER NOT NULL
);
CREATE INDEX entries_at ON entries(at);
