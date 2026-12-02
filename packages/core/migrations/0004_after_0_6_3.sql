CREATE TABLE `event_deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`subscription_id` text NOT NULL,
	`seq` integer,
	`body` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`subscription_id`) REFERENCES `event_subscriptions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `event_deliveries_subscription_seq_unique` ON `event_deliveries` (`subscription_id`,`seq`);--> statement-breakpoint
CREATE INDEX `event_deliveries_status_idx` ON `event_deliveries` (`subscription_id`,`status`,`seq`);--> statement-breakpoint
CREATE INDEX `event_deliveries_created_idx` ON `event_deliveries` (`created_at`);--> statement-breakpoint
CREATE TABLE `event_endpoint_verifications` (
	`user_id` text NOT NULL,
	`client_id` text NOT NULL,
	`url` text NOT NULL,
	`host` text NOT NULL,
	`verified_at` integer,
	`attempted_at` integer NOT NULL,
	`failed_at` integer,
	PRIMARY KEY(`user_id`, `client_id`, `url`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`client_id`) REFERENCES `oidc_clients`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `event_endpoint_verifications_user_idx` ON `event_endpoint_verifications` (`user_id`,`attempted_at`);--> statement-breakpoint
CREATE INDEX `event_endpoint_verifications_host_idx` ON `event_endpoint_verifications` (`host`,`attempted_at`);--> statement-breakpoint
CREATE TABLE `event_journal` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`event_id` text NOT NULL,
	`event_type` text NOT NULL,
	`mailbox_id` text,
	`data` text NOT NULL,
	`occurred_at` integer NOT NULL,
	`journaled_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `event_journal_event_unique` ON `event_journal` (`event_id`);--> statement-breakpoint
CREATE INDEX `event_journal_type_seq_idx` ON `event_journal` (`event_type`,`seq`);--> statement-breakpoint
CREATE INDEX `event_journal_journaled_idx` ON `event_journal` (`journaled_at`);--> statement-breakpoint
CREATE TABLE `event_journal_pruned` (
	`event_type` text PRIMARY KEY NOT NULL,
	`through_seq` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `event_subscriptions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`client_id` text NOT NULL,
	`url` text NOT NULL,
	`event_type` text NOT NULL,
	`arguments` text NOT NULL,
	`secret` text NOT NULL,
	`previous_secret` text,
	`previous_secret_until` integer,
	`expires_at` integer NOT NULL,
	`position` integer NOT NULL,
	`terminated_at` integer,
	`last_delivery_at` integer,
	`last_error` text,
	`failed_since` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`client_id`) REFERENCES `oidc_clients`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `event_subscriptions_type_idx` ON `event_subscriptions` (`event_type`);--> statement-breakpoint
CREATE INDEX `event_subscriptions_user_idx` ON `event_subscriptions` (`user_id`);--> statement-breakpoint
CREATE INDEX `event_subscriptions_expiry_idx` ON `event_subscriptions` (`expires_at`);