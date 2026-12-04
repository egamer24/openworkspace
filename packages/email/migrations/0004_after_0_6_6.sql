-- Addresses are the mail module's now. Core's first migration made the table and its indexes, so this takes them over as they are.
CREATE TABLE IF NOT EXISTS `mailboxes` (
	`id` text PRIMARY KEY NOT NULL,
	`local_part` text NOT NULL,
	`domain` text NOT NULL,
	`display_name` text NOT NULL,
	`owner_user_id` text,
	`team_id` text,
	`delivery` text DEFAULT 'inbox' NOT NULL,
	`alias_of` text,
	`forward_to` text,
	`catch_all` integer DEFAULT false NOT NULL,
	`list_posting` text DEFAULT 'workspace' NOT NULL,
	`is_primary` integer DEFAULT false NOT NULL,
	`created_by_user_id` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`alias_of`) REFERENCES `mailboxes`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "mailboxes_primary_owner_check" CHECK("mailboxes"."is_primary" = 0 OR "mailboxes"."owner_user_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `mailboxes_address_unique` ON `mailboxes` (`domain`,`local_part`);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `mailboxes_owner_primary_unique` ON `mailboxes` (`owner_user_id`) WHERE "mailboxes"."is_primary" = 1;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `mailboxes_owner_idx` ON `mailboxes` (`owner_user_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `mailboxes_team_idx` ON `mailboxes` (`team_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `mailboxes_alias_of_idx` ON `mailboxes` (`alias_of`);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `mailboxes_catch_all_unique` ON `mailboxes` (`domain`) WHERE "mailboxes"."catch_all" = 1;--> statement-breakpoint
CREATE VIEW `mailbox_access` AS 
  SELECT id AS mailbox_id, owner_user_id AS user_id, 1 AS can_send
  FROM mailboxes
  WHERE owner_user_id IS NOT NULL AND delivery = 'inbox'
  UNION ALL
  SELECT mailboxes.id, team_membership.user_id,
    team_membership.permissions IS NULL
      OR 'send_mail' IN (SELECT value FROM json_each(team_membership.permissions))
  FROM mailboxes
  INNER JOIN team_membership ON team_membership.team_id = mailboxes.team_id
  WHERE mailboxes.delivery = 'inbox'
;