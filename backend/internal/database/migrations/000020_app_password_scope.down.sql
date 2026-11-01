ALTER TABLE sc_app_passwords DROP COLUMN IF EXISTS scope;
ALTER TABLE sc_app_passwords DROP COLUMN IF EXISTS read_only;
ALTER TABLE sc_app_passwords DROP COLUMN IF EXISTS path_prefix;
ALTER TABLE sc_app_passwords DROP COLUMN IF EXISTS expires_at;
