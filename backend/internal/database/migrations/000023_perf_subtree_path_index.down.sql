-- 000023_perf_subtree_path_index.down.sql
-- 回滚 000023:移除子树枚举的前缀索引。
-- 回滚后 ListSubtreeByPath 恢复为 Seq Scan(功能不受影响,仅规模化性能回退)。
DROP INDEX IF EXISTS idx_nodes_path_pattern;
