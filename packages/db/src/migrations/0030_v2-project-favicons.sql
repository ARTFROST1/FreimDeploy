CREATE TABLE `project_favicons` (
	`project_id` text PRIMARY KEY NOT NULL,
	`bytes` blob NOT NULL,
	`content_type` text NOT NULL,
	`source_url` text NOT NULL,
	`etag` text NOT NULL,
	`byte_size` integer NOT NULL,
	`fetched_at` text DEFAULT (datetime('now')) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
