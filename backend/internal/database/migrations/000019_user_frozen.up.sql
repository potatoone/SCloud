-- 用户软删除(冻结)支持:新增 frozen_at 时间戳列。
-- 非 NULL 表示账号已冻结(可恢复),冻结仅打时间戳,不删文件、不动分享。
ALTER TABLE sc_users ADD COLUMN frozen_at TIMESTAMP NULL;
