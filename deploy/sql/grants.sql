-- InkPrep post-migration grants template. Run connected to the target database
-- as the migrator role (or a superuser) AFTER server/scripts/migrate-database.ts
-- has created/updated core, ai, ops tables and schema_migrations.
--
-- Required psql variables: migrator_role, app_role, ro_role
--   psql -v ON_ERROR_STOP=1 \
--     -v migrator_role=inkprep_prod_migrator \
--     -v app_role=inkprep_prod_app \
--     -v ro_role=inkprep_prod_ro \
--     -f deploy/sql/grants.sql

\set ON_ERROR_STOP on

BEGIN;
SELECT current_database() ~ '^inkprep(_[a-z0-9_]+)?$'
  AND :'app_role' = current_database() || '_app'
  AND :'migrator_role' = current_database() || '_migrator'
  AND :'ro_role' = current_database() || '_ro' AS safe_target \gset
\if :safe_target
\else
  \echo 'Refusing a mismatched InkPrep database or role prefix.'
  ROLLBACK;
  DO $$ BEGIN RAISE EXCEPTION 'Unsafe target'; END $$;
\endif
-- Production/demo runtime namespaces: demo/demo_ai/demo_ops are pre-created and
-- migrated by the migrator so demoStore() never creates schemas at runtime.
GRANT USAGE ON SCHEMA core, ai, ops, demo, demo_ai, demo_ops TO :"app_role", :"ro_role";
GRANT CREATE ON SCHEMA core, ai, ops, demo, demo_ai, demo_ops TO :"migrator_role";
REVOKE CREATE ON SCHEMA core, ai, ops, demo, demo_ai, demo_ops FROM PUBLIC;
REVOKE CREATE ON SCHEMA core, ai, ops, demo, demo_ai, demo_ops FROM :"app_role", :"ro_role";

-- Runtime application: DML only (no CREATE/ALTER/DROP/TRUNCATE/REFERENCES).
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA core, ai, ops, demo, demo_ai, demo_ops TO :"app_role";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA core, ai, ops, demo, demo_ai, demo_ops TO :"app_role";
REVOKE TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA core, ai, ops, demo, demo_ai, demo_ops FROM :"app_role";
REVOKE CREATE ON SCHEMA core, ai, ops, demo, demo_ai, demo_ops FROM :"app_role";

REVOKE INSERT, UPDATE, DELETE ON ops.schema_migrations, demo_ops.schema_migrations FROM :"app_role";
-- Explicit diagnostics allowlist. No private learning data or future tables.
REVOKE ALL ON ALL TABLES IN SCHEMA core, ai, ops, demo, demo_ai, demo_ops FROM :"ro_role";
GRANT SELECT ON core.papers, core.items, core.materials, core.listening_segments,
  core.listening_cues, ops.schema_migrations TO :"ro_role";

-- Future migrations run as migrator_role automatically grant runtime privileges.
ALTER DEFAULT PRIVILEGES FOR ROLE :"migrator_role" IN SCHEMA core
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"app_role";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migrator_role" IN SCHEMA ai
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"app_role";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migrator_role" IN SCHEMA ops
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"app_role";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migrator_role" IN SCHEMA demo
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"app_role";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migrator_role" IN SCHEMA demo_ai
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"app_role";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migrator_role" IN SCHEMA demo_ops
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"app_role";

ALTER DEFAULT PRIVILEGES FOR ROLE :"migrator_role" IN SCHEMA core
  GRANT USAGE, SELECT ON SEQUENCES TO :"app_role";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migrator_role" IN SCHEMA ai
  GRANT USAGE, SELECT ON SEQUENCES TO :"app_role";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migrator_role" IN SCHEMA ops
  GRANT USAGE, SELECT ON SEQUENCES TO :"app_role";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migrator_role" IN SCHEMA demo
  GRANT USAGE, SELECT ON SEQUENCES TO :"app_role";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migrator_role" IN SCHEMA demo_ai
  GRANT USAGE, SELECT ON SEQUENCES TO :"app_role";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migrator_role" IN SCHEMA demo_ops
  GRANT USAGE, SELECT ON SEQUENCES TO :"app_role";

COMMIT;
