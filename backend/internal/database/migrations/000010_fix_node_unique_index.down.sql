-- 000010_fix_node_unique_index.down.sql
-- 回滚:重建 000008 引入的部分唯一索引(仅对存活且 sha256 非空的行生效)。
-- PostgreSQL 与 SQLite 均支持带 WHERE 的部分唯一索引。

CREATE UNIQUE INDEX IF NOT EXISTS uniq_nodes_sha_storage_alive
ON sc_nodes(sha256, storage_id)
WHERE deleted_at IS NULL AND sha256 IS NOT NULL;
