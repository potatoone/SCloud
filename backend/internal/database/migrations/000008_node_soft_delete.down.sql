-- 000008_node_soft_delete.down.sql
-- 回退:移除 deleted_at 列,恢复全量唯一约束

-- 删除部分唯一索引
DROP INDEX IF EXISTS uniq_nodes_parent_name_alive;
DROP INDEX IF EXISTS uniq_nodes_sha_storage_alive;

-- 恢复全量唯一约束
-- PostgreSQL:
DO $$
BEGIN
    ALTER TABLE sc_nodes ADD CONSTRAINT sc_nodes_parent_id_name_key UNIQUE (parent_id, name);
    ALTER TABLE sc_nodes ADD CONSTRAINT sc_nodes_sha256_storage_id_key UNIQUE (sha256, storage_id);
EXCEPTION WHEN OTHERS THEN
    NULL;
END $$;

-- 删除 deleted_at 列
ALTER TABLE sc_nodes DROP COLUMN IF EXISTS deleted_at;
DROP INDEX IF EXISTS idx_nodes_deleted_at;
