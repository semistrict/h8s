CREATE TABLE `h8s_audit_log` (
	`id` text PRIMARY KEY NOT NULL,
	`scope` text NOT NULL,
	`region_id` text,
	`actor` text NOT NULL,
	`skill_name` text,
	`action` text NOT NULL,
	`detail` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `h8s_cluster_meta` (
	`id` integer PRIMARY KEY NOT NULL,
	`cluster_id` text NOT NULL,
	`intent_version` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `h8s_global_rollouts` (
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
	`canary_region` text,
	`target_regions_json` text NOT NULL,
	`region_statuses_json` text NOT NULL,
	`diagnosis` text,
	`prompt` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `h8s_global_routes` (
	`id` text PRIMARY KEY NOT NULL,
	`service` text NOT NULL,
	`version` text NOT NULL,
	`region_id` text NOT NULL,
	`node_id` text NOT NULL,
	`address` text NOT NULL,
	`weight` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `h8s_regions` (
	`region_id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`location_hint` text,
	`display_name` text,
	`status` text DEFAULT 'healthy' NOT NULL,
	`connected_nodes` integer DEFAULT 0 NOT NULL,
	`traffic_weight` integer DEFAULT 50 NOT NULL,
	`active_version` text,
	`last_heartbeat_at` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `h8s_skills` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`scope` text NOT NULL,
	`description` text NOT NULL,
	`triggers_json` text NOT NULL,
	`markdown` text NOT NULL,
	`updated_at` integer NOT NULL
);
