-- 000009_desktop_dirs.down.sql
-- 回退：删除补建的 desktop 子目录（仅删除 ID >= 9000000000000000 的补建记录）

DELETE FROM sc_nodes
WHERE name = 'desktop'
  AND path LIKE '/home/%/desktop'
  AND id >= 9000000000000000;
