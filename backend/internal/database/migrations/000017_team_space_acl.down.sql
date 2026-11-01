-- 000017_team_space_acl.down.sql
-- 回滚团队空间与 ACL 打通相关的两列。
ALTER TABLE sc_team_space_members DROP COLUMN perm;
ALTER TABLE sc_team_spaces DROP COLUMN root_path;
