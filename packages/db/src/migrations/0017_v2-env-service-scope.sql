DROP INDEX `idx_env_variables_project_key`;--> statement-breakpoint
ALTER TABLE `env_variables` ADD `service_id` text REFERENCES services(id) ON DELETE cascade;--> statement-breakpoint
-- D-P2-6: SQLite treats NULL != NULL in a UNIQUE index, so a plain
-- composite unique on the nullable service_id column would let unlimited
-- project-wide (service_id IS NULL) duplicates of the same key through.
-- This expression index is NOT representable in drizzle's schema builder
-- (no COALESCE support), so it is intentionally absent from
-- src/schema/env-variables.ts and from this migration's meta snapshot's
-- index list — this raw SQL statement is the only source of truth for it.
-- See migration-0017-env-service-scope.test.ts for the enforced semantics.
CREATE UNIQUE INDEX `idx_env_variables_scope_key` ON `env_variables` (`project_id`, COALESCE(`service_id`, ''), `key`);