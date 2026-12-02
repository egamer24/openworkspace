CREATE TABLE `oidc_client_assertions` (
	`client_id` text NOT NULL,
	`jti` text NOT NULL,
	`expires_at` integer NOT NULL,
	PRIMARY KEY(`client_id`, `jti`),
	FOREIGN KEY (`client_id`) REFERENCES `oidc_clients`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `oidc_client_assertions_expires_idx` ON `oidc_client_assertions` (`expires_at`);--> statement-breakpoint
ALTER TABLE `oidc_clients` ADD `assertion_keys` text;