CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,          -- YYYY-MM-DD
  text TEXT NOT NULL,         -- the message as you wrote it; parsed when read
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, day, text)
);
CREATE INDEX IF NOT EXISTS logs_user_day ON logs (user_id, day);
