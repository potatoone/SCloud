-- 000024_team_space_icon.down.sql
-- 回滚团队空间图标列。
ALTER TABLE sc_team_spaces DROP COLUMN icon;
