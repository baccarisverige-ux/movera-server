-- v0.18.202 step 4d (contract.json#driverNoticeGroups.clientHeader): the app's X-Movera-Client on each session (a valid
-- value only, at most 120 characters; nothing personal). Additive (Rule 21); ADD COLUMN without default rewrites no row
-- and the length CHECK is added NOT VALID, then validated (Rule 46).
ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS client text;
ALTER TABLE auth_sessions ADD CONSTRAINT auth_sessions_client_length CHECK (client IS NULL OR length(client) <= 120) NOT VALID;
ALTER TABLE auth_sessions VALIDATE CONSTRAINT auth_sessions_client_length;
-- undo:
-- ALTER TABLE auth_sessions DROP CONSTRAINT IF EXISTS auth_sessions_client_length;
-- ALTER TABLE auth_sessions DROP COLUMN IF EXISTS client;
