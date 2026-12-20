-- reader-floor: 1
CREATE TABLE proposals (
    tenant_id integer NOT NULL,
    id text COLLATE "C" NOT NULL,
    target_agent text COLLATE "C" NOT NULL,
    status text COLLATE "C" NOT NULL,
    source text COLLATE "C" NOT NULL,
    target_key text COLLATE "C" NOT NULL,
    rule_key text COLLATE "C" NOT NULL,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    payload text COLLATE "C" NOT NULL,
    PRIMARY KEY (tenant_id, id)
);
SELECT foxwarm_tenant_table('proposals', 'SELECT, INSERT, UPDATE');
CREATE INDEX proposals_agent ON proposals (tenant_id, target_agent, status);

CREATE TABLE review_runs (
    tenant_id integer NOT NULL,
    id text COLLATE "C" NOT NULL,
    kind text COLLATE "C" NOT NULL,
    agent text COLLATE "C" NOT NULL,
    session_id text COLLATE "C",
    started_at bigint NOT NULL,
    finished_at bigint,
    status text COLLATE "C" NOT NULL,
    detail text COLLATE "C",
    proposals integer NOT NULL DEFAULT 0,
    PRIMARY KEY (tenant_id, id)
);
SELECT foxwarm_tenant_table('review_runs', 'SELECT, INSERT, UPDATE');
CREATE INDEX review_runs_agent ON review_runs (tenant_id, agent, kind, started_at);

CREATE TABLE review_watermarks (
    tenant_id integer NOT NULL,
    session_id text COLLATE "C" NOT NULL,
    reviewed_through bigint NOT NULL,
    updated_at bigint NOT NULL,
    PRIMARY KEY (tenant_id, session_id)
);
SELECT foxwarm_tenant_table('review_watermarks', 'SELECT, INSERT, UPDATE');

CREATE TABLE fact_ledger (
    tenant_id integer NOT NULL,
    session_id text COLLATE "C" NOT NULL,
    block_id bigint NOT NULL,
    hash text COLLATE "C" NOT NULL,
    agent text COLLATE "C" NOT NULL,
    kind text COLLATE "C" NOT NULL,
    text text COLLATE "C" NOT NULL,
    context text COLLATE "C",
    attributed_to text COLLATE "C" NOT NULL,
    created_at bigint NOT NULL,
    state text COLLATE "C" NOT NULL,
    state_ref text COLLATE "C",
    updated_at bigint NOT NULL,
    PRIMARY KEY (tenant_id, session_id, block_id, hash)
);
SELECT foxwarm_tenant_table('fact_ledger', 'SELECT, INSERT, UPDATE');
CREATE INDEX fact_ledger_hash ON fact_ledger (tenant_id, hash);
