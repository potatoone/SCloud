-- 000013_share_remark.up.sql
-- 分享备注(必填) + 按创建时间筛选的索引。
--
-- 背景:分享链接是独立于 ACL 权限体系的凭证(改权限不影响已发出的链接),
-- 因此"链接管理"成为唯一的安全阀 —— 用户必须凭备注辨认"这条链接是给谁的、
-- 为什么发的"。没有备注时,列表只剩文件名与过期时间,时间一长无从判断该撤销
-- 哪一条。故备注定为必填。
--
-- 双方言兼容:ADD COLUMN IF NOT EXISTS 会在 SQLite 侧被
-- database.translateForSQLite 降级为 ADD COLUMN;SQLite 的 ADD COLUMN 要求
-- 新增列带默认值,故 NOT NULL DEFAULT '' 不可省略。
ALTER TABLE sc_shares ADD COLUMN IF NOT EXISTS remark VARCHAR(100) NOT NULL DEFAULT '';

-- 管理端全站分享列表与用户侧列表都按创建时间倒序分页,无索引时为全表扫描 + 排序。
CREATE INDEX IF NOT EXISTS idx_shares_created_at ON sc_shares(created_at);
