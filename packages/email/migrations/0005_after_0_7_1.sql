CREATE TABLE `mail_delivery_reports` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`domain` text NOT NULL,
	`reporter` text NOT NULL,
	`reporter_domain` text NOT NULL,
	`report_id` text NOT NULL,
	`begins_at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	`received_at` integer NOT NULL,
	`passed` integer NOT NULL,
	`failed` integer NOT NULL,
	`details` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mail_delivery_reports_report_idx` ON `mail_delivery_reports` (`kind`,`reporter_domain`,`report_id`,`domain`);--> statement-breakpoint
CREATE INDEX `mail_delivery_reports_ends_idx` ON `mail_delivery_reports` (`ends_at`);--> statement-breakpoint
CREATE INDEX `mail_delivery_reports_received_idx` ON `mail_delivery_reports` (`kind`,`received_at`);