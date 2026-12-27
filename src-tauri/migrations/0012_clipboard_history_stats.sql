-- 单行统计与历史变更共用事务。升级时只统计一次已有普通记录。
CREATE TABLE clipboard_history_stats (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    regular_count INTEGER NOT NULL CHECK (regular_count >= 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

INSERT INTO clipboard_history_stats (id, regular_count, created_at, updated_at)
SELECT 1, COUNT(*), CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM clipboard_items WHERE is_pinned = 0 AND is_favorite = 0;

CREATE TRIGGER history_regular_insert AFTER INSERT ON clipboard_items
WHEN NEW.is_pinned = 0 AND NEW.is_favorite = 0
BEGIN
    UPDATE clipboard_history_stats SET regular_count = regular_count + 1, updated_at = CURRENT_TIMESTAMP;
END;

CREATE TRIGGER history_regular_delete AFTER DELETE ON clipboard_items
WHEN OLD.is_pinned = 0 AND OLD.is_favorite = 0
BEGIN
    UPDATE clipboard_history_stats SET regular_count = regular_count - 1, updated_at = CURRENT_TIMESTAMP;
END;

CREATE TRIGGER history_regular_update AFTER UPDATE OF is_pinned, is_favorite ON clipboard_items
WHEN (OLD.is_pinned = 0 AND OLD.is_favorite = 0) <> (NEW.is_pinned = 0 AND NEW.is_favorite = 0)
BEGIN
    UPDATE clipboard_history_stats
    SET regular_count = regular_count + CASE WHEN NEW.is_pinned = 0 AND NEW.is_favorite = 0 THEN 1 ELSE -1 END,
        updated_at = CURRENT_TIMESTAMP;
END;
