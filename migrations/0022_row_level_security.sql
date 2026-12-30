-- Turns on row-level security (RLS) for each table in the public schema.
-- Supabase gives the anon and authenticated roles access to the public schema
-- through its Data API (REST). Production is safe only because those grants
-- were revoked by hand. A new project, a restore, or new default privileges
-- would bring them back. With RLS on and no policy, those roles see no rows.
--
-- The app connects as the owner of the tables, and an owner skips RLS (the
-- tables do not use FORCE ROW LEVEL SECURITY), so the app does not change.
-- A new table needs ALTER TABLE ... ENABLE ROW LEVEL SECURITY in its own
-- migration. The Migrations workflow fails a pull request without it.
DO $$
DECLARE
  t record;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.tablename);
  END LOOP;
END
$$;
