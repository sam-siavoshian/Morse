CREATE TABLE messages (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation TEXT    NOT NULL,           -- the app's own id for the chat/channel
  text         TEXT    NOT NULL,
  send_at      INTEGER NOT NULL,           -- epoch ms
  status       TEXT    NOT NULL DEFAULT 'scheduled', -- scheduled | due | sent | cancelled
  created_at   INTEGER NOT NULL,
  due_at       INTEGER,
  pushed_at    INTEGER,
  sent_at      INTEGER
);
CREATE INDEX messages_status ON messages (status, send_at);
