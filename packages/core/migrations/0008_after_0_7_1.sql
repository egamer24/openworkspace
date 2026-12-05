ALTER TABLE `sessions` ADD `device_key` text;--> statement-breakpoint
ALTER TABLE `sessions` ADD `device_required` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `sessions` ADD `device_challenge` text;--> statement-breakpoint
ALTER TABLE `sessions` ADD `device_challenge_at` integer;--> statement-breakpoint
ALTER TABLE `sessions` ADD `bound_token_hash` text;--> statement-breakpoint
ALTER TABLE `sessions` ADD `bound_until` integer;