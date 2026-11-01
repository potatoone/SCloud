-- 000012_index_performance.down.sql
-- 回滚 000012: 删除性能优化补充的索引。

DROP INDEX IF EXISTS idx_sessions_expires_at;
DROP INDEX IF EXISTS idx_share_visits_visited_at;
