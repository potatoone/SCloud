-- 回滚 000022: 移除新增索引,恢复回收站单列索引
DROP INDEX IF EXISTS idx_seclog_active_users;
DROP INDEX IF EXISTS idx_recycle_owner_time;
DROP INDEX IF EXISTS idx_recycle_deleted_by_time;

CREATE INDEX IF NOT EXISTS idx_recycle_user ON sc_recycle(deleted_by);
