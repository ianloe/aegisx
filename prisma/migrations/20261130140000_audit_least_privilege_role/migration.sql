-- Create a dedicated non-owner, non-superuser role for the application runtime.
-- Migrations and seeds run as the database owner; the runtime app connects as aegisx_app.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aegisx_app') THEN
    CREATE ROLE aegisx_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO aegisx_app;

-- Grant read/write on application tables, then restrict AuditLogEntry to SELECT + INSERT only.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO aegisx_app;
REVOKE ALL PRIVILEGES ON TABLE "AuditLogEntry" FROM aegisx_app;
GRANT SELECT, INSERT ON TABLE "AuditLogEntry" TO aegisx_app;

-- Keep Prisma migration history read-only to the application role.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE "_prisma_migrations" FROM aegisx_app;

-- Grant sequence usage for inserts.
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO aegisx_app;

-- Ensure future tables/sequences created by migrations are also accessible to aegisx_app.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aegisx_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO aegisx_app;
