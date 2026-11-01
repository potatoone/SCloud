-- 000007_refine.up.sql
-- 数据库表设计完善:回收站快照、缺失字段、缺失索引、时间戳统一

-- ============================================================
-- 1. sc_recycle: 补节点快照字段
--    删除时 node 被物理删除,回收记录须保存完整快照以支持还原。
--    还原时从快照重建 node(复用原 node_id),恢复路径与父子关系。
-- ============================================================

ALTER TABLE sc_recycle ADD COLUMN IF NOT EXISTS name        VARCHAR(255);
ALTER TABLE sc_recycle ADD COLUMN IF NOT EXISTS is_dir     BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE sc_recycle ADD COLUMN IF NOT EXISTS size_bytes BIGINT NOT NULL DEFAULT 0;
ALTER TABLE sc_recycle ADD COLUMN IF NOT EXISTS sha256      VARCHAR(64);
ALTER TABLE sc_recycle ADD COLUMN IF NOT EXISTS storage_path VARCHAR(512);
ALTER TABLE sc_recycle ADD COLUMN IF NOT EXISTS storage_id VARCHAR(32);
ALTER TABLE sc_recycle ADD COLUMN IF NOT EXISTS mime        VARCHAR(128);
ALTER TABLE sc_recycle ADD COLUMN IF NOT EXISTS ext         VARCHAR(32);
ALTER TABLE sc_recycle ADD COLUMN IF NOT EXISTS owner_id    BIGINT;
ALTER TABLE sc_recycle ADD COLUMN IF NOT EXISTS parent_id  BIGINT;

CREATE INDEX IF NOT EXISTS idx_recycle_node ON sc_recycle(node_id);

-- ============================================================
-- 2. sc_nodes: 补缩略图状态位
--    列表页快速判断是否已生成缩略图,避免每次试探性查缓存。
-- ============================================================

ALTER TABLE sc_nodes ADD COLUMN IF NOT EXISTS has_thumb BOOLEAN NOT NULL DEFAULT FALSE;

-- ============================================================
-- 3. sc_users: 补部门路径
--    OAuth/OrgSync 涉及部门信息,持久化到用户记录。
-- ============================================================

ALTER TABLE sc_users ADD COLUMN IF NOT EXISTS dept_path VARCHAR(256);

-- ============================================================
-- 4. sc_shares: 补 updated_at + 缺失索引
--    分享可 PATCH 更新,需追踪最后修改时间。
-- ============================================================

ALTER TABLE sc_shares ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_shares_node   ON sc_shares(node_id);
CREATE INDEX IF NOT EXISTS idx_shares_expire ON sc_shares(expire_at);

-- ============================================================
-- 5. sc_storage_backends: 补 updated_at
--    后端配置可 PATCH 更新,需追踪变更时间。
-- ============================================================

ALTER TABLE sc_storage_backends ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

-- ============================================================
-- 6. sc_node_versions: 补 mime/ext
--    版本快照记录当时的文件类型,重命名改扩展名后历史版本仍可正确预览。
-- ============================================================

ALTER TABLE sc_node_versions ADD COLUMN IF NOT EXISTS mime VARCHAR(128);
ALTER TABLE sc_node_versions ADD COLUMN IF NOT EXISTS ext  VARCHAR(32);

-- ============================================================
-- 7. ACL 反查索引
--    支持按 user_id / group_id 反查其拥有的全部 ACL。
-- ============================================================

CREATE INDEX IF NOT EXISTS idx_acl_user_uid   ON sc_acl_users(user_id);
CREATE INDEX IF NOT EXISTS idx_acl_group_gid  ON sc_acl_groups(group_id);

-- ============================================================
-- 8. 统一时间戳类型:sc_auth_providers TIMESTAMP → TIMESTAMPTZ
--    与其他表保持一致,避免时区信息丢失。
-- ============================================================

ALTER TABLE sc_auth_providers ALTER COLUMN created_at TYPE TIMESTAMPTZ USING created_at AT TIME ZONE 'UTC';
ALTER TABLE sc_auth_providers ALTER COLUMN updated_at TYPE TIMESTAMPTZ USING updated_at AT TIME ZONE 'UTC';
