-- 000008_node_soft_delete.up.sql
-- 为 sc_nodes 增加软删除支持:
--   1. 新增 deleted_at 列(GORM 软删除字段)
--   2. 将 UNIQUE(parent_id, name) 和 UNIQUE(sha256, storage_id) 改为部分唯一索引
--      (仅对 deleted_at IS NULL 的行生效),使软删除的节点不阻止同路径/同 hash 的新建。

-- 1. 新增 deleted_at 列
ALTER TABLE sc_nodes ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_nodes_deleted_at ON sc_nodes(deleted_at);

-- 2. 删除旧的唯一约束(PostgreSQL 用 DROP CONSTRAINT,SQLite 用 DROP INDEX)
-- PostgreSQL:
DO $$
BEGIN
    -- sc_nodes 的唯一约束名由 PostgreSQL 自动生成,按模式查找并删除
    ALTER TABLE sc_nodes DROP CONSTRAINT IF EXISTS sc_nodes_parent_id_name_key;
    ALTER TABLE sc_nodes DROP CONSTRAINT IF EXISTS sc_nodes_sha256_storage_id_key;
EXCEPTION WHEN OTHERS THEN
    NULL;
END $$;

-- SQLite(无 DO 块,用 DROP INDEX IF EXISTS 兼容)
-- SQLite 的唯一约束以 index 形式存在
DROP INDEX IF EXISTS sqlite_autoindex_sc_nodes_1;
DROP INDEX IF EXISTS sqlite_autoindex_sc_nodes_2;

-- 3. 创建部分唯一索引(仅对未删除的行生效)
-- PostgreSQL 和 SQLite 均支持 partial unique index
CREATE UNIQUE INDEX IF NOT EXISTS uniq_nodes_parent_name_alive ON sc_nodes(parent_id, name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_nodes_sha_storage_alive ON sc_nodes(sha256, storage_id) WHERE deleted_at IS NULL AND sha256 IS NOT NULL;
