-- reader-floor: 1
-- A checkpoint records a projected physical tool message, even when it had no effects.
-- Cascades also follow identity moves and exact compensation by older Archive writers.
CREATE TABLE archive_effects_metadata (
    tenant_id integer NOT NULL,
    session_id text COLLATE "C" NOT NULL,
    seq bigint NOT NULL,
    PRIMARY KEY (tenant_id, session_id, seq),
    FOREIGN KEY (tenant_id, session_id, seq) REFERENCES archive_messages
        ON UPDATE CASCADE ON DELETE CASCADE
);
SELECT foxwarm_tenant_table('archive_effects_metadata', 'SELECT, INSERT, DELETE');
CREATE INDEX archive_messages_tool_sources ON archive_messages (tenant_id, session_id, seq) WHERE role = 'tool';

CREATE TABLE archive_tool_effects (
    tenant_id integer NOT NULL,
    session_id text COLLATE "C" NOT NULL,
    seq bigint NOT NULL,
    part integer NOT NULL,
    sub integer NOT NULL,
    agent text COLLATE "C",
    started_at bigint NOT NULL,
    duration_ms double precision,
    origin text COLLATE "C" NOT NULL,
    tool text COLLATE "C" NOT NULL,
    source text COLLATE "C",
    server text COLLATE "C",
    node text COLLATE "C",
    action text COLLATE "C",
    outcome text COLLATE "C" NOT NULL,
    error_type text COLLATE "C",
    approval text COLLATE "C",
    approver text COLLATE "C",
    rules text COLLATE "C",
    summary text COLLATE "C",
    input_seq bigint,
    initiator_kind text COLLATE "C",
    initiator_id text COLLATE "C",
    initiator_from text COLLATE "C",
    run_id text COLLATE "C",
    refs text COLLATE "C",
    PRIMARY KEY (tenant_id, session_id, seq, part, sub),
    FOREIGN KEY (tenant_id, session_id, seq) REFERENCES archive_effects_metadata
        ON UPDATE CASCADE ON DELETE CASCADE
);
SELECT foxwarm_tenant_table('archive_tool_effects', 'SELECT, INSERT, DELETE');
CREATE INDEX archive_tool_effects_time ON archive_tool_effects (tenant_id, started_at);
