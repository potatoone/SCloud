-- 000021_perf_login_recent_index.up.sql
-- P2-5 性能 #3 / #1:给两个已由 EXPLAIN 证实为 Seq Scan 的热点补索引
-- (双方言: PostgreSQL / SQLite 均执行,GORM AutoMigrate 不会建表达式索引 /
--  部分索引,故必须写在迁移里)

-- #3 登录 / 按名解析(user_repo.go FindByUsername)
--   查询条件为 LOWER(username) = LOWER(?),函数包裹使 username 上的普通
--   (唯一)索引不可用于该谓词 → Seq Scan,登录耗时随用户数线性增长。
--   LOWER(username) 表达式索引可让该谓词直接走索引查找。
CREATE INDEX IF NOT EXISTS idx_users_username_lower ON sc_users (LOWER(username));

-- #1 /files/recent(file_service.go Recent)
--   Recent 以 500/批按 owner_id 翻页扫属主全部节点、丢弃目录后自行计数。
--   部分索引只收录文件行,把扫描面从"属主全部节点"收敛到"属主的文件节点",
--   同时 (owner_id, updated_at DESC) 可直接满足排序、去掉每批的排序步骤。
--
--   注意:这是**治标** —— 翻页扫描本身没改(重度用户仍要翻 N/500 页),
--   彻底修法是把 Recent 改成带 is_dir = false 的单查询(单次 LIMIT/OFFSET)。
--   索引先行是因为它零业务风险、对中小规模用户即刻生效。
--
-- 部署提示:CREATE INDEX(非 CONCURRENTLY)在建索引期间阻塞该表的写入,而主进程
--   启动时同步执行迁移 —— 百万行级 sc_nodes 上首次启动会明显变慢。生产大库建议
--   在部署窗口内执行,或先手工 `CREATE INDEX CONCURRENTLY` 建好(IF NOT EXISTS
--   会让本迁移变成 no-op)。迁移器每条语句跑在独立事务里,故这里不能用 CONCURRENTLY。
CREATE INDEX IF NOT EXISTS idx_nodes_owner_updated_file
    ON sc_nodes (owner_id, updated_at DESC)
    WHERE is_dir = false;
