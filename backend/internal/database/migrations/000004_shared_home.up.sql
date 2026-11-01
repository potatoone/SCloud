-- 共享空间根目录: path=/shared, is_dir=true, 无 parent
-- 个人空间根目录: path=/home, is_dir=true, 无 parent
-- OwnerID 取第一个用户(通常为 admin),无用户时跳过
-- ON CONFLICT DO NOTHING 双方言兼容(SQLite 3.24+ 与 PostgreSQL 均支持)
INSERT INTO sc_nodes (id, parent_id, name, path, is_dir, size_bytes, storage_id, owner_id)
SELECT 2, NULL, 'shared', '/shared', TRUE, 0, 'local', id FROM sc_users ORDER BY id LIMIT 1
ON CONFLICT DO NOTHING;

INSERT INTO sc_nodes (id, parent_id, name, path, is_dir, size_bytes, storage_id, owner_id)
SELECT 3, NULL, 'home', '/home', TRUE, 0, 'local', id FROM sc_users ORDER BY id LIMIT 1
ON CONFLICT DO NOTHING;
