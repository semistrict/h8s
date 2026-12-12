CREATE TABLE `h8s_threads` (
	`id` text PRIMARY KEY NOT NULL,
	`owner` text NOT NULL,
	`conversation` integer NOT NULL,
	`title` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `h8s_threads_conversation_unique` ON `h8s_threads` (`conversation`);