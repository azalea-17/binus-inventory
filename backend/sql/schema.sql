CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS items (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name varchar(100) NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 100),
    code varchar(30) NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9][A-Z0-9-]{1,29}$'),
    category text NOT NULL CHECK (category IN ('Elektronik', 'Furnitur', 'Laboratorium', 'Perlengkapan')),
    location varchar(100) NOT NULL CHECK (char_length(btrim(location)) BETWEEN 2 AND 100),
    quantity integer NOT NULL CHECK (quantity BETWEEN 0 AND 100000),
    status text NOT NULL CHECK (status IN ('available', 'borrowed', 'maintenance'))
);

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

CREATE TABLE IF NOT EXISTS users (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name varchar(80) NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 80),
    email varchar(120) NOT NULL UNIQUE CHECK (email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
    department varchar(80) NOT NULL DEFAULT 'Campus Operations' CHECK (char_length(btrim(department)) BETWEEN 2 AND 80),
    password_hash text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notes (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title varchar(120) NOT NULL CHECK (char_length(btrim(title)) BETWEEN 2 AND 120),
    content text NOT NULL CHECK (char_length(btrim(content)) BETWEEN 1 AND 4000),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Aktifkan Row Level Security (RLS) pada tabel catatan pribadi.
-- FORCE memastikan pemilik tabel non-superuser tetap tunduk pada policy RLS.
ALTER TABLE notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE notes FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS notes_select_own ON notes;
CREATE POLICY notes_select_own ON notes
    FOR SELECT
    USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::integer);

DROP POLICY IF EXISTS notes_insert_own ON notes;
CREATE POLICY notes_insert_own ON notes
    FOR INSERT
    WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::integer);

DROP POLICY IF EXISTS notes_update_own ON notes;
CREATE POLICY notes_update_own ON notes
    FOR UPDATE
    USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::integer)
    WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::integer);

DROP POLICY IF EXISTS notes_delete_own ON notes;
CREATE POLICY notes_delete_own ON notes
    FOR DELETE
    USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::integer);

-- Role non-superuser yang dipakai backend saat menjalankan query bertag RLS.
DO $$
DECLARE
    target_schema text := current_schema();
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
        CREATE ROLE app_user NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
    END IF;
    IF current_user <> 'app_user' THEN
        EXECUTE format('GRANT app_user TO %I', current_user);
    END IF;
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO app_user', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I.items, %I.users, %I.notes TO app_user', target_schema, target_schema, target_schema);
    EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO app_user', target_schema);
END $$;
