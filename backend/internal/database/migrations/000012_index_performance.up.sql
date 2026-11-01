-- 000012_index_performance.up.sql
-- P2 性能优化:高频查询路径补齐索引(双方言: PostgreSQL / SQLite 均执行)
-- 1. sc_sessions(expires_at): 过期会话清理任务(cleanExpiredSessions)
--    按 expires_at < now 查询,无索引时为全表扫描。
-- 2. sc_share_visits(visited_at): 访问记录按时间查询/统计;
--    注:该表时间列为 visited_at(非 created_at),以实际 schema 为准。

CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sc_sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_share_visits_visited_at ON sc_share_visits(visited_at);
