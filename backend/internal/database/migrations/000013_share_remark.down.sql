-- 000013_share_remark.down.sql
-- 回滚分享备注列与其索引。
DROP INDEX IF EXISTS idx_shares_created_at;
ALTER TABLE sc_shares DROP COLUMN remark;
