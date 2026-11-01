-- 团队空间图标:纯展示字段,存图标短名(与前端 createIcon 的 ICON_MAP 键同口径,
-- 如 folder_shared / group_work / storage);空串 = 前端回退默认图标。
--
-- 为什么不在库里加 CHECK 枚举:图标集随前端增删,写进约束会让"加一个图标"变成一次
-- 数据库迁移;渲染侧对未知名称本就留空(createIcon 未命中即无字形),故只在服务层
-- 做长度与字符集校验。
--
-- 双方言兼容:ADD COLUMN IF NOT EXISTS 在 SQLite 侧被 translateForSQLite 降级为
-- ADD COLUMN,而 SQLite 要求新增列带默认值,故 NOT NULL DEFAULT 不可省略(同 000013/000017)。
ALTER TABLE sc_team_spaces ADD COLUMN IF NOT EXISTS icon VARCHAR(64) NOT NULL DEFAULT '';
