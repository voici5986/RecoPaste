CREATE TABLE saved_clips (
    id          TEXT    PRIMARY KEY,
    name        TEXT    NOT NULL,
    content     TEXT    NOT NULL,
    format      TEXT    NOT NULL CHECK (format IN ('plaintext', 'markdown', 'code')),
    language    TEXT,
    is_sensitive INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT    NOT NULL,
    updated_at  TEXT    NOT NULL,
    CHECK (trim(name) <> ''),
    CHECK (trim(content) <> '')
);

CREATE INDEX idx_saved_clips_updated_order ON saved_clips (updated_at DESC, created_at DESC);
