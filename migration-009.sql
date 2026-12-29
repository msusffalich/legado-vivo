-- Personal inbox. No family reads, memory rows or public upload paths.
CREATE TABLE IF NOT EXISTS muse_connections (
  owner_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  digest TEXT UNIQUE NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS muse_drafts (
  id UUID PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  title TEXT NOT NULL,
  story TEXT NOT NULL,
  place TEXT NOT NULL,
  event_date TEXT NOT NULL,
  wants_photos BOOLEAN NOT NULL,
  photo_count INTEGER NOT NULL CHECK (photo_count BETWEEN 0 AND 10),
  stored_bytes INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, request_id)
);
CREATE TABLE IF NOT EXISTS muse_photos (
  draft_id UUID REFERENCES muse_drafts(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  extension TEXT NOT NULL,
  original BYTEA NOT NULL,
  preview BYTEA NOT NULL,
  PRIMARY KEY (draft_id, position)
);
