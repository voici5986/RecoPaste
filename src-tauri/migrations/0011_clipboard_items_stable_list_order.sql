DROP INDEX IF EXISTS idx_clipboard_items_list_order;
CREATE INDEX idx_clipboard_items_list_order
    ON clipboard_items (is_pinned DESC, updated_at DESC, created_at DESC, id DESC);

DROP INDEX IF EXISTS idx_clipboard_items_group_order;
CREATE INDEX idx_clipboard_items_group_order
    ON clipboard_items (group_id, is_pinned DESC, updated_at DESC, created_at DESC, id DESC)
    WHERE group_id IS NOT NULL;
