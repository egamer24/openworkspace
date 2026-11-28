CREATE TABLE `auto_reply_log` (
	`sender_address` text PRIMARY KEY NOT NULL,
	`last_replied_at` integer NOT NULL,
	`last_original_email_id` text NOT NULL,
	`last_outbound_message_id` text
);
--> statement-breakpoint
CREATE INDEX `auto_reply_log_replied_idx` ON `auto_reply_log` (`last_replied_at`);--> statement-breakpoint
CREATE TABLE `auto_reply_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`enabled` integer NOT NULL,
	`starts_at` integer,
	`ends_at` integer,
	`reply_interval_days` integer NOT NULL,
	`inside` text NOT NULL,
	`outside` text NOT NULL,
	`updated_by` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `drafts` (
	`user_id` text NOT NULL,
	`id` text NOT NULL,
	`kind` text NOT NULL,
	`source_email_id` text,
	`conversation_id` text,
	`reply_mode` text,
	`to_json` text NOT NULL,
	`cc_json` text NOT NULL,
	`bcc_json` text NOT NULL,
	`reply_to` text,
	`subject` text NOT NULL,
	`body_text` text NOT NULL,
	`body_html` text,
	`editor_html` text,
	`attachments_json` text DEFAULT '[]' NOT NULL,
	`version` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `id`)
);
--> statement-breakpoint
CREATE INDEX `drafts_user_updated_idx` ON `drafts` (`user_id`,`updated_at`);--> statement-breakpoint
CREATE TABLE `jmap_changes` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`type` text NOT NULL,
	`id` text NOT NULL,
	`kind` text NOT NULL,
	`user_id` text
);
--> statement-breakpoint
CREATE INDEX `jmap_changes_type_seq_idx` ON `jmap_changes` (`type`,`seq`);--> statement-breakpoint
CREATE TABLE `mail_rules` (
	`id` text PRIMARY KEY NOT NULL,
	`position` integer NOT NULL,
	`name` text NOT NULL,
	`enabled` integer NOT NULL,
	`match` text NOT NULL,
	`conditions_json` text NOT NULL,
	`actions_json` text NOT NULL,
	`stop_processing` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `mail_rules_position_idx` ON `mail_rules` (`position`);--> statement-breakpoint
ALTER TABLE `conversations` ADD `state_changed_at` integer;--> statement-breakpoint
CREATE INDEX `conversations_state_changed_idx` ON `conversations` (`mailbox_state`,`state_changed_at`);--> statement-breakpoint
ALTER TABLE `emails` ADD `backup_sha256` text;--> statement-breakpoint
-- JMAP change log. A message deleted with its conversation logs no thread
-- update after the thread's destruction; a draft is a thread of its own.
CREATE TRIGGER `jmap_email_created` AFTER INSERT ON `emails` BEGIN
  INSERT INTO jmap_changes (type, id, kind) VALUES ('Email', NEW.id, 'created'), ('Thread', NEW.conversation_id, 'updated');
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_email_updated` AFTER UPDATE ON `emails` WHEN OLD.backup_sha256 IS NEW.backup_sha256 BEGIN
  INSERT INTO jmap_changes (type, id, kind) VALUES ('Email', NEW.id, 'updated'), ('Thread', NEW.conversation_id, 'updated');
  INSERT INTO jmap_changes (type, id, kind) SELECT 'Thread', OLD.conversation_id, 'updated' WHERE OLD.conversation_id IS NOT NEW.conversation_id;
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_email_destroyed` AFTER DELETE ON `emails` BEGIN
  INSERT INTO jmap_changes (type, id, kind) VALUES ('Email', OLD.id, 'destroyed');
  INSERT INTO jmap_changes (type, id, kind)
    SELECT 'Thread', OLD.conversation_id, 'updated'
    WHERE EXISTS (SELECT 1 FROM conversations WHERE id = OLD.conversation_id);
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_thread_created` AFTER INSERT ON `conversations` BEGIN
  INSERT INTO jmap_changes (type, id, kind) VALUES ('Thread', NEW.id, 'created');
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_thread_moved` AFTER UPDATE ON `conversations` WHEN OLD.mailbox_state IS NOT NEW.mailbox_state OR OLD.folder_id IS NOT NEW.folder_id BEGIN
  INSERT INTO jmap_changes (type, id, kind) SELECT 'Email', id, 'updated' FROM emails WHERE conversation_id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_thread_destroyed` AFTER DELETE ON `conversations` BEGIN
  INSERT INTO jmap_changes (type, id, kind) VALUES ('Thread', OLD.id, 'destroyed');
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_email_read` AFTER INSERT ON `email_read_states` BEGIN
  INSERT INTO jmap_changes (type, id, kind, user_id) VALUES ('Email', NEW.email_id, 'updated', NEW.user_id);
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_email_unread` AFTER DELETE ON `email_read_states` BEGIN
  INSERT INTO jmap_changes (type, id, kind, user_id) VALUES ('Email', OLD.email_id, 'updated', OLD.user_id);
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_draft_created` AFTER INSERT ON `drafts` BEGIN
  INSERT INTO jmap_changes (type, id, kind, user_id) VALUES ('Email', NEW.id, 'created', NEW.user_id);
  INSERT INTO jmap_changes (type, id, kind, user_id) VALUES ('Thread', NEW.id, 'created', NEW.user_id);
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_draft_updated` AFTER UPDATE ON `drafts` BEGIN
  INSERT INTO jmap_changes (type, id, kind, user_id) VALUES ('Email', NEW.id, 'updated', NEW.user_id);
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_draft_destroyed` AFTER DELETE ON `drafts` BEGIN
  INSERT INTO jmap_changes (type, id, kind, user_id) VALUES ('Email', OLD.id, 'destroyed', OLD.user_id);
  INSERT INTO jmap_changes (type, id, kind, user_id) VALUES ('Thread', OLD.id, 'destroyed', OLD.user_id);
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_folder_created` AFTER INSERT ON `folders` BEGIN
  INSERT INTO jmap_changes (type, id, kind) VALUES ('Mailbox', NEW.id, 'created');
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_folder_updated` AFTER UPDATE ON `folders` BEGIN
  INSERT INTO jmap_changes (type, id, kind) VALUES ('Mailbox', NEW.id, 'updated');
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_folder_destroyed` AFTER DELETE ON `folders` BEGIN
  INSERT INTO jmap_changes (type, id, kind) VALUES ('Mailbox', OLD.id, 'destroyed');
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_system_folder_placed` AFTER INSERT ON `system_folder_order` BEGIN
  INSERT INTO jmap_changes (type, id, kind) VALUES ('Mailbox', NEW.folder_id, 'updated');
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_system_folder_moved` AFTER UPDATE ON `system_folder_order` BEGIN
  INSERT INTO jmap_changes (type, id, kind) VALUES ('Mailbox', NEW.folder_id, 'updated');
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_system_folder_reset` AFTER DELETE ON `system_folder_order` BEGIN
  INSERT INTO jmap_changes (type, id, kind) VALUES ('Mailbox', OLD.folder_id, 'updated');
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_changes_pruned` AFTER INSERT ON `jmap_changes` WHEN NEW.seq % 1000 = 0 BEGIN
  DELETE FROM jmap_changes WHERE seq <= NEW.seq - 100000;
END;
--> statement-breakpoint
ALTER TABLE `emails` ADD `raw_size` integer;--> statement-breakpoint
ALTER TABLE `emails` ADD `sent_at` integer;--> statement-breakpoint
ALTER TABLE `drafts` ADD `forwarded_attachment_ids` text;--> statement-breakpoint
-- Search covers the address headers and keeps quoted text in a column of its
-- own: a preview may itself come from a quote, so it stays out of authored
-- hits. Existing mail and new arrivals use the same projection; only address
-- values become search terms, and From and To can be searched on their own.
CREATE VIEW email_search_document AS
SELECT id AS email_id, conversation_id, subject,
  (SELECT group_concat(atom, ' ') FROM json_tree(from_json) WHERE type = 'text') AS sender,
  (SELECT group_concat(atom, ' ') FROM json_tree(to_json) WHERE type = 'text') AS recipients,
  (SELECT group_concat(atom, ' ') FROM json_tree(json_array(json(reply_to_json), json(cc_json), json(bcc_json)))
    WHERE type = 'text') AS other_addresses,
  coalesce(body_text, '') || ' ' || CASE WHEN coalesce(quoted_text, '') = '' THEN coalesce(preview, '') ELSE '' END AS body,
  coalesce(quoted_text, '') AS quoted
FROM emails;
--> statement-breakpoint
DROP TABLE email_search;
--> statement-breakpoint
CREATE VIRTUAL TABLE email_search USING fts5(
  email_id UNINDEXED, conversation_id UNINDEXED, subject, sender, recipients, other_addresses, body, quoted,
  tokenize = 'unicode61 remove_diacritics 2'
);
--> statement-breakpoint
INSERT INTO email_search SELECT * FROM email_search_document;--> statement-breakpoint
CREATE TABLE `spam_undo_receipts` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`receipt` text NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `spam_undo_receipts_expires_at_idx` ON `spam_undo_receipts` (`expires_at`);