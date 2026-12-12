CREATE TABLE `h8s_agent_events` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`owner` text,
	`sender` text NOT NULL,
	`recipient` text,
	`topic` text NOT NULL,
	`body` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `h8s_agent_inboxes` (
	`agent` text PRIMARY KEY NOT NULL,
	`topics` text NOT NULL,
	`cursor` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `h8s_region_wakes` (
	`region_id` text PRIMARY KEY NOT NULL,
	`at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `h8s_threads` ADD `parent_id` text;