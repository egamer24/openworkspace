CREATE TABLE `mail_archive_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`mailbox_id` text NOT NULL,
	`direction` text NOT NULL,
	`source_key` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`archive_key` text NOT NULL,
	`sha256` text,
	`size` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`archived_at` integer
);
--> statement-breakpoint
CREATE INDEX `mail_archive_entries_status_idx` ON `mail_archive_entries` (`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `mail_archive_entries_source_idx` ON `mail_archive_entries` (`source_key`);--> statement-breakpoint
CREATE INDEX `mail_archive_entries_mailbox_idx` ON `mail_archive_entries` (`mailbox_id`,`status`);--> statement-breakpoint
CREATE TABLE `signatures` (
	`user_id` text,
	`mailbox_id` text,
	`html` text NOT NULL,
	`text` text NOT NULL,
	`images` text NOT NULL,
	`use_on_new` integer DEFAULT true NOT NULL,
	`use_on_reply` integer DEFAULT true NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mailbox_id`) REFERENCES `mailboxes`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "signatures_one_owner" CHECK(("signatures"."user_id" is null) <> ("signatures"."mailbox_id" is null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `signatures_user_idx` ON `signatures` (`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `signatures_mailbox_idx` ON `signatures` (`mailbox_id`);