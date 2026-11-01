-- 000015_node_path_unique.up.sql
-- 为 sc_nodes.path 增加「存活节点」部分唯一索引，把「Path 全局唯一」这一数据模型
-- 不变量下沉到数据库层兜底。
--
-- 背景: sc_nodes 只对 (parent_id, name) 建唯一约束，path 仅普通索引。
-- 系统大量以 FindByPath 的返回节点做 OwnerID/ACL 判定，一旦同 path 出现多行
-- 存活节点，鉴权可能命中错误 owner。path 与 (parent_id, name) 约束的是同一
-- 不变量(path = 父路径 + "/" + name)，加唯一索引不会引入新的冲突场景。
--
-- 与 000008 一致: 使用 WHERE deleted_at IS NULL 的部分唯一索引，软删除节点
-- 不阻止同路径新建，回收站恢复时由 service 层处理同名冲突。
-- PostgreSQL 与 SQLite 均支持 partial unique index。

CREATE UNIQUE INDEX IF NOT EXISTS uniq_nodes_path_alive ON sc_nodes(path) WHERE deleted_at IS NULL;
