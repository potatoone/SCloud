-- 000002_user_apps.down.sql
-- 回滚用户自定义应用表
-- 注意:migrations/* 归 CONTRACT 独占,本文件按文档定义创建,待 CONTRACT 确认。

DROP TABLE IF EXISTS sc_user_apps;
