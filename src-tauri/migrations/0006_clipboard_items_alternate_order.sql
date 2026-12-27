CREATE INDEX idx_clipboard_items_created_order
    ON clipboard_items (is_pinned DESC, created_at DESC);

CREATE INDEX idx_clipboard_items_use_count_order
    ON clipboard_items (is_pinned DESC, use_count DESC, created_at DESC);
