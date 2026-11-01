-- 回滚 000019:移除 frozen_at 列。
ALTER TABLE sc_users DROP COLUMN frozen_at;
