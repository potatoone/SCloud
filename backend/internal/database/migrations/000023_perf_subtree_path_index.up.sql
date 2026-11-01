-- 000023_perf_subtree_path_index.up.sql
-- P2-5 性能 #2:子树枚举(ListSubtreeByPath)的前缀索引
-- (双方言:PostgreSQL 用 *_pattern_ops;SQLite 侧由 translateForSQLite 剥离
--  该算子修饰符,退化为普通索引)

-- node_repo.go ListSubtreeByPath 的查询形态是:
--     WHERE path LIKE '<root>/%' AND deleted_at IS NULL
-- 该查询被 zip 打包 / 目录复制 / 索引同步 / 递归统计等路径调用,是中等规模部署下
-- 最先退化的查询之一。
--
-- 数据库排序规则不是 C 时,普通 btree 索引无法服务前导 LIKE:btree 的排序次序
-- 与"按字节前缀比较"不一致,优化器只能退化成 Seq Scan。EXPLAIN 实测(本修复前):
--     Seq Scan on sc_nodes  (filter: path ~~ '/home/<user>/%'::text)
-- 表规模到百万行时该计划即"每次子树枚举都全表扫一遍"。
--
-- *_pattern_ops 操作符类让索引按"逐字节"排序,PG 因此能把
-- `LIKE 'prefix%'` 改写成范围条件(见下),从而走索引:
--     Index Cond: ((path::text ~>=~ '/home/<user>/') AND (path::text ~<~ '/home/<user>0'))
-- EXPLAIN 实测(本修复后):Seq Scan → Index Scan,规模化的增长曲线由线性变为对数。
--
-- 代价:该索引会增加写入开销,并与既有 idx_nodes_path(等值查找用)并存。
-- 等值查询不受影响(仍走 idx_nodes_path),故不替换、只新增。
CREATE INDEX IF NOT EXISTS idx_nodes_path_pattern
    ON sc_nodes (path varchar_pattern_ops);
