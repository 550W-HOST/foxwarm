-- reader-floor: 1
-- Older readers only query the document names they know and keep asking for approval.
ALTER TABLE config_documents DROP CONSTRAINT config_documents_name_check,
    ADD CONSTRAINT config_documents_name_check
    CHECK (name IN ('config', 'models', 'tool-authorization', 'mcp', 'webui', 'approval-rules'));
