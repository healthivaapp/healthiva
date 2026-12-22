# Healthiva Database Tests

> **WARNING: DISPOSABLE TESTING DATABASE ONLY (`healthiva-db-testing`)**
>
> All scripts in this directory—especially `recovery_cleanup_healthiva_db_testing.sql` and `concurrency_and_security_tests.mjs`—are **exclusively for disposable testing databases**.
>
> **NEVER** execute any test or fixture cleanup script against the original/production Healthiva database.
> **NEVER** commit passwords, database connection strings, or private environment variables.

## Files
- `patient_import_export_database_integration_tests.sql`: Single-session PostgreSQL integration tests (wrapped in `BEGIN ... ROLLBACK`).
- `concurrency_and_security_tests.mjs`: Multi-connection Node.js (`pg`) concurrency and security test suite. Requires `CONFIRM_TEST_DB=healthiva-db-testing`, `TEST_PROJECT_REF`, `ALLOW_TEST_TRIGGER_CLEANUP=true`, and `DATABASE_URL` environment variables.
- `recovery_cleanup_healthiva_db_testing.sql`: Emergency synthetic fixture cleanup script for `healthiva-db-testing` only.
