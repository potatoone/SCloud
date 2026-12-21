-- 回填 sc_recycle.owner_id
--
-- 背景：000007_refine 加 owner_id 列时没有 DEFAULT、也没有回填，而 Go 结构体
-- models.Recycle.OwnerID 是 int64，NULL 被读成 0。此后的删除路径
-- （operation_service 的 deleteOne）一直在写 OwnerID，所以只有这段窗口期的行会
-- 留下 owner_id IS NULL / 0。
--
-- 影响：回收站列表口径是「删除者 ∪ 属主」，而还原/彻底删除的口径是「仅属主或
-- admin」，于是这批行看得见却动不了 —— 点"清空回收站"或"还原"全部无效
-- （Empty 静默跳过、Restore 返回无操作权限）。
--
-- sc_nodes.owner_id 是文件属主的权威来源（节点行在软删期间仍在），据此回填。
UPDATE sc_recycle AS r
   SET owner_id = n.owner_id
  FROM sc_nodes AS n
 WHERE n.id = r.node_id
   AND (r.owner_id IS NULL OR r.owner_id = 0)
   AND n.owner_id IS NOT NULL
   AND n.owner_id <> 0;