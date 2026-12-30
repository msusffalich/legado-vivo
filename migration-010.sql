-- A new or existing connection has no family grant until its owner opts in.
ALTER TABLE muse_connections ADD COLUMN IF NOT EXISTS membership_id INTEGER REFERENCES memberships(id) ON DELETE SET NULL;
ALTER TABLE muse_photos ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'photo'
  CHECK (kind IN ('photo','video','audio','document'));
ALTER TABLE muse_drafts
  ADD COLUMN IF NOT EXISTS video_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS audio_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS doc_count INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS muse_albums (
  id UUID PRIMARY KEY,
  membership_id INTEGER NOT NULL REFERENCES memberships(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  title TEXT NOT NULL,
  narrative TEXT NOT NULL,
  ids INTEGER[] NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (membership_id, request_id)
);
