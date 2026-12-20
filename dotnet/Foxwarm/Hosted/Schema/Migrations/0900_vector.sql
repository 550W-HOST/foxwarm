-- reader-floor: 1
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector' AND extnamespace = 'public'::regnamespace) THEN
        RAISE EXCEPTION 'Hosted PostgreSQL requires pgvector. Install the server extension and run CREATE EXTENSION vector WITH SCHEMA public in this database as its administrator before db migrate.';
    END IF;
END $$;

-- The shared embedding recipe uses qwen3-embedding:0.6b, 1024 components. IDs are
-- local to the physical branch, so its key can follow an Archive identity rename.
CREATE TABLE vector_documents (
    tenant_id integer NOT NULL,
    session_id text COLLATE "C" NOT NULL,
    id text COLLATE "C" NOT NULL,
    lane text COLLATE "C" NOT NULL,
    agent text COLLATE "C" NOT NULL,
    memory_kind text COLLATE "C" NOT NULL,
    start_seq bigint NOT NULL,
    end_seq bigint NOT NULL,
    block_id bigint,
    start_timestamp double precision,
    end_timestamp double precision,
    payload text COLLATE "C" NOT NULL,
    embedding public.vector(1024),
    tokens text[] COLLATE "C",
    search_text text COLLATE "C",
    PRIMARY KEY (tenant_id,session_id,lane,id),
    FOREIGN KEY (tenant_id,session_id) REFERENCES archive_branches ON UPDATE CASCADE ON DELETE CASCADE
);
SELECT foxwarm_tenant_table('vector_documents','SELECT, INSERT, DELETE, UPDATE');
CREATE INDEX vector_documents_embedding ON vector_documents USING hnsw (embedding public.vector_l2_ops) WHERE embedding IS NOT NULL;
CREATE INDEX vector_documents_tokens ON vector_documents USING gin (tokens) WHERE tokens IS NOT NULL;
CREATE TABLE vector_checkpoints (
    tenant_id integer NOT NULL,
    session_id text COLLATE "C" NOT NULL,
    lane text COLLATE "C" NOT NULL,
    raw_seq bigint NOT NULL,
    raw_tail bigint NOT NULL,
    block_id bigint NOT NULL,
    PRIMARY KEY (tenant_id,session_id,lane),
    FOREIGN KEY (tenant_id,session_id) REFERENCES archive_branches ON UPDATE CASCADE ON DELETE CASCADE
);
SELECT foxwarm_tenant_table('vector_checkpoints','SELECT, INSERT, UPDATE, DELETE');
