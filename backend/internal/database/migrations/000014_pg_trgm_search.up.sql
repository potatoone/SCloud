-- 000014_pg_trgm_search.up.sql
-- PostgreSQL 专用:用 pg_trgm 三元组 GIN 索引替代迁移 000011 中失效的 name_tsv 全文检索。
--
-- 背景:
--   000011 创建的 name_tsv = to_tsvector('simple', name) 对中文不做分词,
--   整个中文文件名被当成单个 lexeme,导致中文子串/前缀检索(报告 / 报告:*)全部失效;
--   且应用搜索代码实际使用的是内联 to_tsvector('simple', name),从未引用 name_tsv 列,
--   故 name_tsv 生成列 + idx_nodes_name_tsv 是「死索引」(每次写都维护却从未被查询)。
--
-- 本迁移:
--   1. 启用内置扩展 pg_trgm(无需额外 OS 包 / 中文词典);
--   2. 回收死索引 / 生成列 name_tsv;
--   3. 在 name 上建 gin_trgm_ops GIN 索引,使任意子串(含中文)走索引检索。
--
-- SQLite:整个 DO 块被迁移器 translateForSQLite 替换为注释跳过
--         (中文搜索走 LIKE 兜底,无需此索引),故对 SQLite 为安全 no-op。

DO $$
BEGIN
    -- 1) 启用 pg_trgm 内置扩展(幂等)
    IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
        EXECUTE 'CREATE EXTENSION IF NOT EXISTS pg_trgm';
    END IF;

    -- 2) 回收迁移 000011 遗留的死索引 / 生成列(name_tsv 在应用代码中从未被查询)
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'sc_nodes' AND column_name = 'name_tsv'
    ) THEN
        EXECUTE 'ALTER TABLE sc_nodes DROP COLUMN name_tsv';
    END IF;

    -- 3) 三元组 GIN 索引:支持任意子串(含中文)的索引检索
    IF to_regclass('public.idx_nodes_name_trgm') IS NULL THEN
        EXECUTE 'CREATE INDEX idx_nodes_name_trgm ON sc_nodes USING GIN (name gin_trgm_ops)';
    END IF;
END $$;
