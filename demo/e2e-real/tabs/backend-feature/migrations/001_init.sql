CREATE TABLE sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE session_tabs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  pos INTEGER NOT NULL,
  title TEXT,
  url TEXT NOT NULL
);
CREATE INDEX idx_tabs_session ON session_tabs(session_id);
