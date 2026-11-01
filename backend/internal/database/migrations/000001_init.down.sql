-- 000001_init.down.sql
-- 回滚 SCloud 初始数据库迁移:按依赖逆序删除所有表

DROP TABLE IF EXISTS sc_settings;
DROP TABLE IF EXISTS sc_stats_snapshots;
DROP TABLE IF EXISTS sc_external_identities;
DROP TABLE IF EXISTS sc_app_passwords;
DROP TABLE IF EXISTS sc_sessions;
DROP TABLE IF EXISTS sc_recycle;
DROP TABLE IF EXISTS sc_favorites;
DROP TABLE IF EXISTS sc_share_visits;
DROP TABLE IF EXISTS sc_shares;
DROP TABLE IF EXISTS sc_acl_groups;
DROP TABLE IF EXISTS sc_acl_users;
DROP TABLE IF EXISTS sc_node_versions;
DROP TABLE IF EXISTS sc_nodes;
DROP TABLE IF EXISTS sc_storage_backends;
DROP TABLE IF EXISTS sc_user_groups;
DROP TABLE IF EXISTS sc_groups;
DROP TABLE IF EXISTS sc_users;
