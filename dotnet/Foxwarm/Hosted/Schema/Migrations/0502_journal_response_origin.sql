-- reader-floor: 1
ALTER TABLE llm_journal_attempt_starts
    ADD COLUMN parent_request_id text COLLATE "C",
    ADD COLUMN parent_attempt integer;
