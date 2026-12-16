UPDATE clipboard_items
SET use_count = (
        SELECT SUM(duplicates.use_count)
        FROM clipboard_items AS duplicates
        WHERE duplicates.content_hash = clipboard_items.content_hash
    ),
    updated_at = (
        SELECT MAX(duplicates.updated_at)
        FROM clipboard_items AS duplicates
        WHERE duplicates.content_hash = clipboard_items.content_hash
    ),
    is_favorite = (
        SELECT MAX(duplicates.is_favorite)
        FROM clipboard_items AS duplicates
        WHERE duplicates.content_hash = clipboard_items.content_hash
    ),
    is_pinned = (
        SELECT MAX(duplicates.is_pinned)
        FROM clipboard_items AS duplicates
        WHERE duplicates.content_hash = clipboard_items.content_hash
    ),
    is_sensitive = (
        SELECT MAX(duplicates.is_sensitive)
        FROM clipboard_items AS duplicates
        WHERE duplicates.content_hash = clipboard_items.content_hash
    ),
    -- Keep distinct notes in first-seen order, including embedded newlines.
    note = (
        SELECT group_concat(note, char(10) ORDER BY first_seen)
        FROM (
            SELECT duplicates.note AS note, MIN(duplicates.rowid) AS first_seen
            FROM clipboard_items AS duplicates
            WHERE duplicates.content_hash = clipboard_items.content_hash
              AND trim(duplicates.note) <> ''
            GROUP BY duplicates.note
        )
    ),
    -- A history item has one group. Prefer the most recently used assigned group.
    group_id = (
        SELECT duplicates.group_id
        FROM clipboard_items AS duplicates
        WHERE duplicates.content_hash = clipboard_items.content_hash
          AND duplicates.group_id IS NOT NULL
        ORDER BY duplicates.updated_at DESC, duplicates.rowid DESC
        LIMIT 1
    ),
    source_app_id = COALESCE(
        source_app_id,
        (
            SELECT duplicates.source_app_id
            FROM clipboard_items AS duplicates
            WHERE duplicates.content_hash = clipboard_items.content_hash
              AND duplicates.source_app_id IS NOT NULL
            LIMIT 1
        )
    )
WHERE rowid IN (
    SELECT MIN(rowid)
    FROM clipboard_items
    GROUP BY content_hash
    HAVING COUNT(*) > 1
);

DELETE FROM clipboard_items
WHERE rowid NOT IN (
    SELECT MIN(rowid)
    FROM clipboard_items
    GROUP BY content_hash
);

DROP INDEX idx_clipboard_items_content_hash;

CREATE UNIQUE INDEX idx_clipboard_items_content_hash_unique
    ON clipboard_items (content_hash);
