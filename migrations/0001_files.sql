CREATE TABLE files (
  id TEXT PRIMARY KEY,
  object_key TEXT UNIQUE,
  filename TEXT,
  size INTEGER NOT NULL CHECK (size >= 0),
  delete_hash TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'ready', 'deleted')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  deleted_at INTEGER,
  object_deleted_at INTEGER
);
CREATE INDEX files_expiration ON files(status, expires_at);
CREATE INDEX files_pending ON files(status, created_at);
CREATE INDEX files_tombstones ON files(object_deleted_at);
CREATE TABLE maintenance (key TEXT PRIMARY KEY, value TEXT NOT NULL);
