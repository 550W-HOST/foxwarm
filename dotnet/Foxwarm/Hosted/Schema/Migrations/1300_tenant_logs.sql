-- reader-floor: 1202
-- Complete, masked display records. A retained cursor is independent of the owning replica.
CREATE TABLE tenant_logs (
    tenant_id integer NOT NULL,
    sequence bigint NOT NULL,
    end_offset bigint NOT NULL,
    recorded_ms bigint NOT NULL,
    stored_at timestamptz NOT NULL DEFAULT now(),
    line bytea NOT NULL CHECK (octet_length(line) BETWEEN 1 AND 16384),
    PRIMARY KEY (tenant_id, sequence),
    UNIQUE (tenant_id, end_offset)
);
SELECT foxwarm_tenant_table('tenant_logs', 'SELECT, INSERT, DELETE');
CREATE INDEX tenant_logs_age ON tenant_logs (tenant_id, stored_at);
