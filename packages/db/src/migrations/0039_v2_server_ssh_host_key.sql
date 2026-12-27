ALTER TABLE `servers` ADD `ssh_host_public_key` text;
--> statement-breakpoint
ALTER TABLE `servers` ADD `ssh_host_fingerprint` text;
--> statement-breakpoint
ALTER TABLE `servers` ADD `ssh_host_key_verified_at` text;
