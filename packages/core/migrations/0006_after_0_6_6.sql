-- People sign in as their primary address, which was the mail module's to know.
ALTER TABLE `users` ADD `email` text DEFAULT '' NOT NULL;--> statement-breakpoint
UPDATE `users` SET `email` = (SELECT `local_part` || '@' || `domain` FROM `mailboxes` WHERE `mailboxes`.`owner_user_id` = `users`.`id` AND `mailboxes`.`is_primary` = 1);--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);--> statement-breakpoint
ALTER TABLE `event_journal` RENAME COLUMN "mailbox_id" TO "resource_id";--> statement-breakpoint
ALTER TABLE `webhook_endpoints` RENAME COLUMN "mailbox_ids" TO "resource_ids";--> statement-breakpoint
-- A member's team permissions, sending from the team's addresses the one there was. The views that read the old column go first; mailbox_access is the mail module's from now on, which creates it again.
DROP VIEW `mailbox_access`;--> statement-breakpoint
DROP VIEW `oidc_client_access`;--> statement-breakpoint
DROP VIEW `saml_application_access`;--> statement-breakpoint
DROP VIEW `team_membership`;--> statement-breakpoint
ALTER TABLE `team_members` ADD `permissions` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
UPDATE `team_members` SET `permissions` = '["send_mail"]' WHERE `can_send` = 1;--> statement-breakpoint
ALTER TABLE `team_members` DROP COLUMN `can_send`;--> statement-breakpoint
CREATE VIEW `team_membership` AS 
  SELECT team_members.team_id, team_members.user_id, team_members.permissions
  FROM team_members
  INNER JOIN teams ON teams.id = team_members.team_id
  WHERE teams.everyone = 0
  UNION ALL
  SELECT teams.id, users.id, NULL
  FROM teams
  INNER JOIN users ON users.status = 'active'
  WHERE teams.everyone = 1
;--> statement-breakpoint
CREATE VIEW `oidc_client_access` AS 
  SELECT oidc_client_access_teams.client_id, team_membership.user_id
  FROM oidc_client_access_teams
  INNER JOIN team_membership ON team_membership.team_id = oidc_client_access_teams.team_id
  INNER JOIN users ON users.id = team_membership.user_id AND users.status = 'active'
  UNION
  SELECT oidc_clients.id, users.id
  FROM oidc_clients
  INNER JOIN users ON users.status = 'active'
  WHERE oidc_clients.registration <> 'admin'
;--> statement-breakpoint
CREATE VIEW `saml_application_access` AS 
  SELECT DISTINCT saml_application_access_teams.application_id, team_membership.user_id
  FROM saml_application_access_teams
  INNER JOIN team_membership ON team_membership.team_id = saml_application_access_teams.team_id
  INNER JOIN users ON users.id = team_membership.user_id AND users.status = 'active'
;
