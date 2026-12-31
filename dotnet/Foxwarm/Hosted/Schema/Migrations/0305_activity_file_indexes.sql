-- reader-floor: 1
-- The Session panel's Files reads each Session's newest rows of one file group and stops, so
-- each group has a partial index over its own tools' successful rows.
CREATE INDEX archive_tool_effects_files_changed ON archive_tool_effects (tenant_id, session_id, started_at, seq, part, sub)
    WHERE outcome='ok' AND refs IS NOT NULL AND tool IN ('write','edit','image_write_to_file','copy_between_nodes');
CREATE INDEX archive_tool_effects_files_memory ON archive_tool_effects (tenant_id, session_id, started_at, seq, part, sub)
    WHERE outcome='ok' AND refs IS NOT NULL AND tool IN ('write_memory','edit_memory','delete_memory','apply_patch_memory');
CREATE INDEX archive_tool_effects_files_sent ON archive_tool_effects (tenant_id, session_id, started_at, seq, part, sub)
    WHERE outcome='ok' AND refs IS NOT NULL AND tool IN ('send_file');
