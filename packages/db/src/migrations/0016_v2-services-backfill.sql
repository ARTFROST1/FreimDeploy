-- Backfill (spec §4.4): every pre-existing project becomes exactly one
-- `services` row named 'app'. serviceName is copied as-is (`fd-<project>`,
-- NOT `fd-<project>-app`) so legacy deploys keep their systemd unit / Caddy
-- route / port identical once the pipeline reads from `services`.
-- WHERE NOT EXISTS makes this idempotent: safe to re-run against a DB that
-- already has services rows (e.g. projects created after 0015 shipped).
INSERT INTO `services` (
	`id`, `project_id`, `server_id`, `name`, `runtime`, `role`,
	`root_dir`, `build_cmd`, `install`, `output_dir`, `start_cmd`,
	`healthcheck_path`, `port`, `service_name`, `domain`,
	`mem_max`, `cpu_quota`, `limit_nofile`, `extra_path`, `status`
)
SELECT
	lower(hex(randomblob(8))),
	`id`,
	`server_id`,
	'app',
	COALESCE(`app_runtime`, CASE WHEN `kind` = 'static' THEN 'static' ELSE 'node' END),
	`role`,
	`root_dir`,
	`build_cmd`,
	'auto',
	`output_dir`,
	`start_cmd`,
	'/',
	`port`,
	`service_name`,
	`domain`,
	`mem_max`,
	`cpu_quota`,
	`limit_nofile`,
	`extra_path`,
	`status`
FROM `projects`
WHERE NOT EXISTS (SELECT 1 FROM `services` s WHERE s.`project_id` = `projects`.`id`);
