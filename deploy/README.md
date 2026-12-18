# InkPrep deployment templates (not auto-deployed)

These are isolated template files; they do not provision or alter the shared
server. Apply only after explicit user approval for the target environment.

## Separation model

- **Migrator role** (`*_migrator`): owns DDL. Used only by
  `pnpm exec tsx server/scripts/migrate-database.ts` with
  `MIGRATOR_DATABASE_URL` (never mounted into API/Worker).
- **Runtime role** (`*_app`): DML only, no CREATE/DDL. Used by API/Worker via
  `DATABASE_URL` with `DATABASE_AUTO_MIGRATE=0`.
- **Read-only role** (`*_ro`): SELECT only, excluding auth session/pairing
  tables; used for diagnostics/queries.
- Separate database, role set, RustFS bucket, env file and Nginx site per
  environment (prod/dev/test).

## Order

1. Connect to the newly approved empty database and run `deploy/sql/roles.sql`
   once as a cluster administrator. Names must be `<db_name>_migrator`,
   `<db_name>_app`, `<db_name>_ro`. Existing roles are never reset.
2. Run migrations once using `deploy/env/migrator.env`:
   `MIGRATOR_DATABASE_URL=... pnpm exec tsx server/scripts/migrate-database.ts`
3. `deploy/sql/grants.sql` connected to the target DB as migrator/superuser.
   Re-run after any migration that adds tables (default privileges cover new
   tables created by migrator). Migrations also provision the fixed isolated
   `demo`/`demo_ai`/`demo_ops` namespaces; grants include them so `demoStore()`
   never needs `CREATE SCHEMA` at runtime.
4. Optionally build the shared API/Worker image from the repository root with
   the root `Dockerfile` (`.dockerignore` excludes `data/`, `.env*`, tests,
   docs and reports): `docker build -t inkprep:local .`. This template does not
   build or deploy automatically.
5. Start API/Worker via `deploy/docker-compose.prod.yml` (or dev template).
   Runtime `openRuntimeDatabase()` never runs DDL; `/api/health` reports schema
   readiness, and the worker fails fast if migrations/role are invalid.

## Health checks and assets

- API healthcheck: `GET /api/health` (public; schema + LLM config status).
- Asset storage helper: `server/services/assets/health.ts`
  (`checkAssetsReadiness`) reports DB schema readiness and RustFS/local bucket
  status without mutating anything.
- Sync one official full track into RustFS (explicit source dir, no default
  official database path):
  `pnpm exec tsx server/scripts/sync-local-sources-to-rustfs.ts --paper CET4-2025-12-1 --source-dir <explicit-dir>`
  Requires `DATABASE_URL` (runtime DML) and RUSTFS_* env; verifies local hash
  against recorded `full_audio_json.sourceHash`, uploads/multipart, verifies
  downloaded object sha256, and registers `media_assets` (`official_audio`).
- Private attachment cleanup jobs (`asset_object_delete` in `ops.ai_jobs`) are
  handled by the worker maintenance lane and can also be drained with
  `pnpm exec tsx server/scripts/process-asset-cleanup.ts`.

## Safety notes

- Never execute `.env` examples directly; replace `CHANGE_ME` values out of band.
- Never expose PostgreSQL/RustFS ports publicly; API binds 127.0.0.1 only.
- Official local `data/sources` is mounted read-only as cold fallback for
  full-track Range reads; private uploads go only to the configured bucket.
- Production compose intentionally does not start PostgreSQL, RustFS, Qdrant or
  Redis; those remain managed, isolated services.
