-- 000011_pg_search_index.down.sql
-- 回滚 000011: 删除 PostgreSQL 全文索引与双方言的收藏索引。

-- PostgreSQL 专用部分(SQLite 下整个 DO 块被迁移器替换为跳过注释)
DO $$
BEGIN
    IF to_regclass('public.idx_nodes_name_tsv') IS NOT NULL THEN
        DROP INDEX idx_nodes_name_tsv;
    END IF;

    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'sc_nodes' AND column_name = 'name_tsv'
    ) THEN
        ALTER TABLE sc_nodes DROP COLUMN name_tsv;
    END IF;
END $$;

DROP INDEX IF EXISTS idx_favorites_node;
