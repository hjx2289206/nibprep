-- InkPrep role bootstrap template (run once as a PostgreSQL superuser/database owner).
-- Required psql variables (example for production):
--   psql -v ON_ERROR_STOP=1 \
--     -v db_name=inkprep_prod \
--     -v migrator_role=inkprep_prod_migrator -v migrator_password='CHANGE_ME' \
--     -v app_role=inkprep_prod_app -v app_password='CHANGE_ME' \
--     -v ro_role=inkprep_prod_ro -v ro_password='CHANGE_ME' \
--     -f deploy/sql/roles.sql
--
-- Create separate role/database/bucket per environment (prod / dev / test).
-- Do not modify shared PostgreSQL global settings.

\set ON_ERROR_STOP on

-- One-time bootstrap only. Never take over an existing cluster role.
BEGIN;
SELECT current_database() = :'db_name'
  AND current_database() ~ '^inkprep(_[a-z0-9_]+)?$'
  AND :'app_role' = :'db_name' || '_app'
  AND :'migrator_role' = :'db_name' || '_migrator'
  AND :'ro_role' = :'db_name' || '_ro' AS safe_target \gset
\if :safe_target
\else
  \echo 'Refusing a mismatched InkPrep database or role prefix.'
  ROLLBACK;
  DO $$ BEGIN RAISE EXCEPTION 'Unsafe target'; END $$;
\endif

CREATE ROLE :"migrator_role" LOGIN PASSWORD :'migrator_password';
CREATE ROLE :"app_role" LOGIN PASSWORD :'app_password';
CREATE ROLE :"ro_role" LOGIN PASSWORD :'ro_password';

-- Lock down default PUBLIC database privileges; only explicit roles may connect.
REVOKE ALL ON DATABASE :"db_name" FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE :"db_name" TO :"migrator_role";
GRANT CONNECT ON DATABASE :"db_name" TO :"app_role", :"ro_role";
GRANT CREATE ON DATABASE :"db_name" TO :"migrator_role";
REVOKE CREATE ON DATABASE :"db_name" FROM :"app_role", :"ro_role";

-- Migration/run separation: app and ro never own schemas or create objects.
GRANT USAGE ON SCHEMA public TO :"migrator_role", :"app_role", :"ro_role";
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM :"app_role", :"ro_role";

COMMIT;

-- Next:
-- 1) Run one-shot migrations with MIGRATOR_DATABASE_URL:
--      pnpm exec tsx server/scripts/migrate-database.ts
-- 2) Run deploy/sql/grants.sql connected to :"db_name" as migrator_role or superuser
--    to grant DML/read privileges and default privileges on core/ai/ops.
