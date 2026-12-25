DROP INDEX IF EXISTS idx_clipboard_items_group_id;

CREATE INDEX idx_clipboard_items_group_order
    ON clipboard_items (group_id, is_pinned DESC, updated_at DESC, created_at DESC)
    WHERE group_id IS NOT NULL;
