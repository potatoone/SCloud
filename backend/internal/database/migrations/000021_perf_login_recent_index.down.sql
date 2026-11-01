-- 000021_perf_login_recent_index.down.sql
-- 回滚 000021: 删除性能补充的两个索引(登录表达式索引 / recent 部分索引)。

DROP INDEX IF EXISTS idx_users_username_lower;
DROP INDEX IF EXISTS idx_nodes_owner_updated_file;
