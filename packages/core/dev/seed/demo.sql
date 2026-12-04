-- Control-plane fixtures only. Modules seed theirs on mock login (their
-- `seedDemo` hook): mail its addresses, team permissions and mail.
-- {{domain}} is the dev stack's primary domain (dev/stack.ts), the first in its domains.
INSERT OR IGNORE INTO users (id, name, email, role, status, created_at, updated_at)
VALUES
  ('usr_demo_admin', 'Sam Brooks', 'sam@{{domain}}', 'admin', 'active', unixepoch() * 1000 - 864000000, unixepoch() * 1000),
  ('usr_demo_member', 'Maya Chen', 'maya@{{domain}}', 'member', 'active', unixepoch() * 1000 - 604800000, unixepoch() * 1000),
  ('usr_demo_invited', 'Alex Rivera', 'alex@{{domain}}', 'member', 'invited', unixepoch() * 1000 - 86400000, unixepoch() * 1000);

INSERT OR IGNORE INTO teams (id, name, slug, description, everyone, created_by_user_id, created_at, updated_at)
VALUES
  ('team_demo_support', 'Customer care', 'customer-care', 'Answers customer mail.', 0, 'usr_demo_admin', unixepoch() * 1000 - 691200000, unixepoch() * 1000),
  ('team_everyone', 'Everyone', 'everyone', 'Everyone active in the workspace', 1, 'usr_demo_admin', unixepoch() * 1000 - 864000000, unixepoch() * 1000);

INSERT OR IGNORE INTO team_members (team_id, user_id, permissions, created_at)
VALUES
  ('team_demo_support', 'usr_demo_admin', '[]', unixepoch() * 1000 - 691200000),
  ('team_demo_support', 'usr_demo_member', '[]', unixepoch() * 1000 - 604800000),
  ('team_demo_support', 'usr_demo_invited', '[]', unixepoch() * 1000 - 86400000);

INSERT OR IGNORE INTO access_links (
  id, kind, user_id, token_hash, created_by_user_id, expires_at, consumed_at, created_at
)
VALUES
  ('lnk_demo_alex_invite', 'invitation', 'usr_demo_invited', '9Uxgs6WM6Ia5Ml4db_j6sZGjtsDbFKQ9Jj3TO6ESrRY', 'usr_demo_admin', unixepoch() * 1000 + 604800000, NULL, unixepoch() * 1000 - 86400000),
  ('lnk_demo_maya_recovery', 'recovery', 'usr_demo_member', 'hW5ljdTB4inQJ655_9Mhv174535vPrClCAFdgi5o5V8', 'usr_demo_admin', unixepoch() * 1000 + 3600000, NULL, unixepoch() * 1000);
