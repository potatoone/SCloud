-- 000007_refine.down.sql
-- 回滚 000007 的全部变更

-- 8. 回退时间戳类型
ALTER TABLE sc_auth_providers ALTER COLUMN created_at TYPE TIMESTAMP USING created_at;
ALTER TABLE sc_auth_providers ALTER COLUMN updated_at TYPE TIMESTAMP USING updated_at;

-- 7. 删除 ACL 反查索引
DROP INDEX IF EXISTS idx_acl_group_gid;
DROP INDEX IF EXISTS idx_acl_user_uid;

-- 6. 删除 sc_node_versions 新增列
ALTER TABLE sc_node_versions DROP COLUMN IF EXISTS ext;
ALTER TABLE sc_node_versions DROP COLUMN IF EXISTS mime;

-- 5. 删除 sc_storage_backends.updated_at
ALTER TABLE sc_storage_backends DROP COLUMN IF EXISTS updated_at;

-- 4. 删除 sc_shares 新增列与索引
DROP INDEX IF EXISTS idx_shares_expire;
DROP INDEX IF EXISTS idx_shares_node;
ALTER TABLE sc_shares DROP COLUMN IF EXISTS updated_at;

-- 3. 删除 sc_users.dept_path
ALTER TABLE sc_users DROP COLUMN IF EXISTS dept_path;

-- 2. 删除 sc_nodes.has_thumb
ALTER TABLE sc_nodes DROP COLUMN IF EXISTS has_thumb;

-- 1. 删除 sc_recycle 快照列与索引
DROP INDEX IF EXISTS idx_recycle_node;
ALTER TABLE sc_recycle DROP COLUMN IF EXISTS parent_id;
ALTER TABLE sc_recycle DROP COLUMN IF EXISTS owner_id;
ALTER TABLE sc_recycle DROP COLUMN IF EXISTS ext;
ALTER TABLE sc_recycle DROP COLUMN IF EXISTS mime;
ALTER TABLE sc_recycle DROP COLUMN IF EXISTS storage_id;
ALTER TABLE sc_recycle DROP COLUMN IF EXISTS storage_path;
ALTER TABLE sc_recycle DROP COLUMN IF EXISTS sha256;
ALTER TABLE sc_recycle DROP COLUMN IF EXISTS size_bytes;
ALTER TABLE sc_recycle DROP COLUMN IF EXISTS is_dir;
ALTER TABLE sc_recycle DROP COLUMN IF EXISTS name;
