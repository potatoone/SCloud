-- 000022_perf_recycle_seclog_index.up.sql
-- P2-5 性能 #4 / #5:回收站列表与安全日志活跃用户计数的索引支撑
-- (双方言: PostgreSQL / SQLite 均执行;DESC 索引无法用 GORM tag 表达,
--  故必须写在迁移里)

-- #4 回收站列表(recycle_repo.go FindByUserID)
--   原查询 `deleted_by = ? OR owner_id = ?` + `ORDER BY deleted_at DESC`
--   的 EXPLAIN 实测为 Seq Scan + Sort(owner_id 上此前连单列索引都没有),
--   随删除量线性恶化。查询已拆成"删除者 / 属主"两支各自走索引的等值查询
--   (OR → UNION 的等价改写),本迁移为两支各补一条覆盖"过滤 + 排序"的复合索引:
--   (归属列, deleted_at DESC, id DESC) 可同时满足等值过滤与倒序取前 K 行。
CREATE INDEX IF NOT EXISTS idx_recycle_deleted_by_time
    ON sc_recycle (deleted_by, deleted_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_recycle_owner_time
    ON sc_recycle (owner_id, deleted_at DESC, id DESC);

-- idx_recycle_user(deleted_by 单列)是上面复合索引的前缀,已完全冗余,
-- 保留只增加写入与膨胀开销。
DROP INDEX IF EXISTS idx_recycle_user;

-- #5 安全日志活跃用户计数(security_log_repo.go CountActiveUsers)
--   查询 `action = 'login' AND status = 'success' AND created_at >= ?` 的
--   COUNT(DISTINCT user_id) 由 stats 轮询周期性执行。四列覆盖索引把
--   "过滤 + 去重列读取"全部收进索引,不必回表,规模化后可避免计数反噬。
--   注:安全日志的保留期清理已由 cleanup 任务实现(默认 90 天,每 6 小时一次),
--   本索引解决的是保留窗口内的聚合查询效率,不改变保留策略。
CREATE INDEX IF NOT EXISTS idx_seclog_active_users
    ON sc_security_logs (action, status, created_at, user_id);
