CREATE INDEX idx_clipboard_items_list_order
    ON clipboard_items (is_pinned DESC, updated_at DESC, created_at DESC);
