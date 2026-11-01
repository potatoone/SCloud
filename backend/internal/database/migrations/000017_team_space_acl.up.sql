-- 团队空间与 ACL 打通:
--   1) root_path —— 空间在共享空间下的根目录(成员通过该目录节点上的用户级 ACL 获得访问权);
--   2) perm      —— 成员权限位掩码,落库以便 ACL 行可重建、可审计。
--
-- 为什么路径创建后不再变:重命名空间只改显示名,不改目录。而移动目录需要重写整棵
-- 子树的 path 并逐层失效权限缓存(这是 operation_service.Rename 的职责),在管理端
-- 重建这套逻辑极易漏失效;故 root_path 视为不可变,改名只影响展示。
--
-- 双方言兼容:ADD COLUMN IF NOT EXISTS 会在 SQLite 侧被 database.translateForSQLite
-- 降级为 ADD COLUMN,而 SQLite 要求新增列带默认值,故 NOT NULL DEFAULT 不可省略(同 000013)。
ALTER TABLE sc_team_spaces ADD COLUMN IF NOT EXISTS root_path VARCHAR(1024) NOT NULL DEFAULT '';

-- 成员权限位掩码,与 sc_acl_users.perm 同口径(有效上限 AllPerms=63)。
-- 默认 51 = Read|Write|Upload|Download:协作所必需,但不含 Delete(4)与 Share(8) ——
-- 成员仍可删除/重命名**自己上传**的节点(权限计算对节点属主短路为全权限),但不能处置
-- 他人文件、也不能把团队内容对外分享;破坏性与权限扩张动作留给空间所有者与管理员。
ALTER TABLE sc_team_space_members ADD COLUMN IF NOT EXISTS perm SMALLINT NOT NULL DEFAULT 51;
