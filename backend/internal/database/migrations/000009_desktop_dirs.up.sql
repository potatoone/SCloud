-- 000009_desktop_dirs.up.sql
-- 为已存在的用户个人空间补建 desktop 子目录
-- 桌面页依赖 /home/<username>/desktop 路径，旧用户注册时未创建此目录

-- 为每个 /home/<username> 目录补建 desktop 子目录（仅当不存在时）
-- 使用 snowflake 风格的固定 ID 段（9000000000000001 起步，避免与运行时 ID 冲突）
-- is_dir 使用 TRUE 字面量（PostgreSQL boolean 与 SQLite 3.23+ 均兼容）
INSERT INTO sc_nodes (id, parent_id, name, path, is_dir, size_bytes, storage_id, owner_id)
SELECT
    9000000000000000 + ROW_NUMBER() OVER (ORDER BY n.id),
    n.id,
    'desktop',
    n.path || '/desktop',
    TRUE,
    0,
    n.storage_id,
    n.owner_id
FROM sc_nodes n
WHERE n.path LIKE '/home/%'
  AND n.path NOT LIKE '/home/%/%'
  AND n.is_dir = TRUE
  AND n.deleted_at IS NULL
  AND NOT EXISTS (
      SELECT 1 FROM sc_nodes c
      WHERE c.parent_id = n.id
        AND c.name = 'desktop'
        AND c.deleted_at IS NULL
  );
