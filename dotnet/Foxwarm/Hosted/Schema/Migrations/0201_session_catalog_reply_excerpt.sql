-- reader-floor: 1
ALTER TABLE session_catalog ADD COLUMN last_reply_excerpt text COLLATE "C";
