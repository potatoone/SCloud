-- 000010_fix_node_unique_index.up.sql
-- 移除与 hash 去重模型矛盾的唯一索引 uniq_nodes_sha_storage_alive。
--
-- 背景: 000008 建立的 UNIQUE(sha256, storage_id) 部分唯一索引禁止同一存储中
-- 出现第二个相同 sha256 的存活节点,而秒传(upload_service)、Complete 复用、
-- Copy 等路径都依赖多节点共享同一 blob(storage_path 内容寻址)。
-- 去重职责由 storage_path(内容寻址路径)承担,该唯一索引必须删除。
--
-- PostgreSQL 与 SQLite 均支持 DROP INDEX IF EXISTS
-- (SQLite 中该索引是部分唯一索引,同样以独立索引形式存在)。

DROP INDEX IF EXISTS uniq_nodes_sha_storage_alive;
