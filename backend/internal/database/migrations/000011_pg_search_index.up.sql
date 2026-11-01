-- 000011_pg_search_index.up.sql
-- 1. sc_favorites 补充 node_id 索引(双方言: PostgreSQL / SQLite 均执行)
-- 2. PostgreSQL 全文检索: sc_nodes 增加 tsvector 生成列 + GIN 索引
--    SQLite 不支持 tsvector,DO $$ 块由迁移器(translateForSQLite)整体跳过。

-- 1. 收藏表按节点查询索引(节点删除时联动清理会按 node_id 查询)
CREATE INDEX IF NOT EXISTS idx_favorites_node ON sc_favorites(node_id);

-- 2. PostgreSQL 专用(SQLite 下整个 DO 块被迁移器替换为跳过注释)
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'sc_nodes' AND column_name = 'name_tsv'
    ) THEN
        ALTER TABLE sc_nodes
            ADD COLUMN name_tsv tsvector
            GENERATED ALWAYS AS (to_tsvector('simple', name)) STORED;
    END IF;

    IF to_regclass('public.idx_nodes_name_tsv') IS NULL THEN
        CREATE INDEX idx_nodes_name_tsv ON sc_nodes USING GIN (name_tsv);
    END IF;
END $$;
