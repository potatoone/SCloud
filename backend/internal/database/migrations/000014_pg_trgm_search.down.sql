-- 000014_pg_trgm_search.down.sql
-- 回滚 000014:删除三元组索引,恢复 name_tsv 生成列 + GIN 索引(回到 000011 状态)。
--
-- 注意:不 DROP pg_trgm 扩展(可能其他对象依赖,且扩展本身无害)。
-- SQLite:整个 DO 块被迁移器替换为注释跳过(000011 的 name_tsv 在 SQLite 下本就未创建)。

DO $$
BEGIN
    IF to_regclass('public.idx_nodes_name_trgm') IS NOT NULL THEN
        EXECUTE 'DROP INDEX idx_nodes_name_trgm';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'sc_nodes' AND column_name = 'name_tsv'
    ) THEN
        EXECUTE 'ALTER TABLE sc_nodes ADD COLUMN name_tsv tsvector GENERATED ALWAYS AS (to_tsvector(''simple'', name)) STORED';
        EXECUTE 'CREATE INDEX idx_nodes_name_tsv ON sc_nodes USING GIN (name_tsv)';
    END IF;
END $$;
