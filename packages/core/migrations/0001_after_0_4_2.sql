CREATE TABLE `backup_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`module` text,
	`cursor` text,
	`part` integer DEFAULT 0 NOT NULL,
	`item_count` integer DEFAULT 0 NOT NULL,
	`new_object_count` integer DEFAULT 0 NOT NULL,
	`new_object_bytes` integer DEFAULT 0 NOT NULL,
	`errors` text DEFAULT '[]' NOT NULL,
	`swept` integer DEFAULT false NOT NULL,
	`lease_until` integer,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`last_progress_at` integer
);
--> statement-breakpoint
CREATE TABLE `scim_rejections` (
	`connection_id` text NOT NULL,
	`kind` text NOT NULL,
	`local_id` text NOT NULL,
	`hash` text NOT NULL,
	`error` text NOT NULL,
	`rejected_at` integer NOT NULL,
	PRIMARY KEY(`connection_id`, `kind`, `local_id`),
	FOREIGN KEY (`connection_id`) REFERENCES `scim_connections`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `mailboxes` ADD `alias_of` text REFERENCES mailboxes(id);--> statement-breakpoint
ALTER TABLE `mailboxes` ADD `forward_to` text;--> statement-breakpoint
ALTER TABLE `mailboxes` ADD `catch_all` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `mailboxes_alias_of_idx` ON `mailboxes` (`alias_of`);--> statement-breakpoint
CREATE UNIQUE INDEX `mailboxes_catch_all_unique` ON `mailboxes` (`domain`) WHERE "mailboxes"."catch_all" = 1;--> statement-breakpoint
DROP VIEW `mailbox_access`;--> statement-breakpoint
CREATE VIEW `mailbox_access` AS 
  SELECT id AS mailbox_id, owner_user_id AS user_id, 1 AS can_send
  FROM mailboxes
  WHERE owner_user_id IS NOT NULL AND delivery = 'inbox'
  UNION ALL
  SELECT mailboxes.id, team_membership.user_id, team_membership.can_send
  FROM mailboxes
  INNER JOIN team_membership ON team_membership.team_id = mailboxes.team_id
  WHERE mailboxes.delivery = 'inbox'
;--> statement-breakpoint
CREATE UNIQUE INDEX `backup_runs_one_running` ON `backup_runs` (`status`) WHERE "backup_runs"."status" = 'running';