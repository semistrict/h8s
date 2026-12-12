CREATE TABLE `h8s_nodes` (
	`node_id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`ip` text NOT NULL,
	`role` text DEFAULT 'worker' NOT NULL,
	`status` text DEFAULT 'online' NOT NULL,
	`workloads_json` text DEFAULT '[]' NOT NULL,
	`last_seen_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `h8s_pending_commands` (
	`request_id` text PRIMARY KEY NOT NULL,
	`node_id` text NOT NULL,
	`command_json` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`result_json` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `h8s_region_alarms` (
	`id` text PRIMARY KEY NOT NULL,
	`reason` text NOT NULL,
	`payload_json` text NOT NULL,
	`fire_at` integer NOT NULL,
	`fired` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `h8s_region_audit` (
	`id` text PRIMARY KEY NOT NULL,
	`actor` text NOT NULL,
	`skill_name` text,
	`action` text NOT NULL,
	`detail` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `h8s_region_meta` (
	`id` integer PRIMARY KEY NOT NULL,
	`region_id` text NOT NULL,
	`provider` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `h8s_region_rollouts` (
	`id` text PRIMARY KEY NOT NULL,
	`intent_version` integer NOT NULL,
	`service` text NOT NULL,
	`baseline_version` text,
	`candidate_version` text NOT NULL,
	`command` text NOT NULL,
	`args_json` text NOT NULL,
	`env_json` text NOT NULL,
	`port` integer NOT NULL,
	`strategy` text NOT NULL,
	`phase` text NOT NULL,
	`status` text NOT NULL,
	`candidate_node` text,
	`candidate_port` integer,
	`soak_seconds` integer DEFAULT 20 NOT NULL,
	`diagnosis` text,
	`prompt` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `h8s_region_routes` (
	`id` text PRIMARY KEY NOT NULL,
	`service` text NOT NULL,
	`version` text NOT NULL,
	`node_id` text NOT NULL,
	`address` text NOT NULL,
	`weight` integer NOT NULL,
	`updated_at` integer NOT NULL
);
