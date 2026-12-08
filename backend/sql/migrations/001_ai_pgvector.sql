-- Migration 001: Enable pgvector embeddings and real-time availability index on items
-- Safe to run multiple times (idempotent).

CREATE EXTENSION IF NOT EXISTS vector;

ALTER TABLE items
    ADD COLUMN IF NOT EXISTS description text NOT NULL DEFAULT '';

ALTER TABLE items
    ADD COLUMN IF NOT EXISTS embedding_model varchar(64) NOT NULL DEFAULT '';

ALTER TABLE items
    ADD COLUMN IF NOT EXISTS embedding_updated_at timestamptz;

CREATE INDEX IF NOT EXISTS items_status_quantity_idx
    ON items (status, quantity);

DO $$
DECLARE
    vec_schema text;
BEGIN
    SELECT n.nspname INTO vec_schema
    FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = 'vector';

    IF vec_schema IS NOT NULL THEN
        EXECUTE format('ALTER TABLE items ADD COLUMN IF NOT EXISTS embedding %I.vector(768)', vec_schema);
        EXECUTE format(
            'CREATE INDEX IF NOT EXISTS items_embedding_hnsw_idx ON items USING hnsw (embedding %I.vector_cosine_ops)',
            vec_schema
        );
    END IF;
END $$;
