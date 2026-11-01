// Package repository 的 NodeRepository GORM 实现。
//
// node_repo.go 实现 sc_nodes 表的 CRUD,支持:
//   - 分页/排序/目录优先的列目录查询
//   - 全文检索(PostgreSQL tsvector,SQLite LIKE 降级)
//   - 路径前缀批量更新(重命名/移动时更新子树 path)
//   - 基于 context 的事务传播
package repository

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"gorm.io/gorm"

	"scloud/internal/models"
)

// ============================================================================
// 事务传播 — 通过 context 注入 *gorm.DB 事务句柄
// ============================================================================

// txCtxKey 是 context 中存储事务句柄的 key 类型。
type txCtxKey struct{}

// WithTx 将一个事务句柄注入 context,使同 context 内的 repo 方法使用该事务。
// 服务层在 db.Transaction(func(tx *gorm.DB) error { ... }) 中调用:
//
//	ctx = repository.WithTx(ctx, tx)
//	return nodeRepo.Update(ctx, node)
func WithTx(ctx context.Context, tx *gorm.DB) context.Context {
	return context.WithValue(ctx, txCtxKey{}, tx)
}

// txFrom 从 context 提取事务句柄;无事务时返回 fallback。
func txFrom(ctx context.Context, fallback *gorm.DB) *gorm.DB {
	if tx, ok := ctx.Value(txCtxKey{}).(*gorm.DB); ok {
		return tx
	}
	return fallback
}

// ============================================================================
// nodeRepo — NodeRepository 实现
// ============================================================================

// NodeRepositoryExt 扩展 NodeRepository 接口,增加全文检索与路径前缀更新方法。
// NewNodeRepo 返回此接口,使调用方可同时使用标准 CRUD 与扩展方法。
type NodeRepositoryExt interface {
	NodeRepository
	// Search 全文检索节点(PG tsvector / SQLite LIKE 降级)。
	Search(ctx context.Context, query string, ownerID int64, opts ListOptions) ([]*models.Node, int64, error)
	// UpdatePathPrefix 批量更新子树路径前缀(重命名/移动时调用)。
	UpdatePathPrefix(ctx context.Context, oldPrefix, newPrefix string) error
	// FindByIDs 按 ID 列表批量查询节点(消除列表场景逐条 FindByID 的 N+1)。
	// 返回按 id 升序排列的节点切片,不存在的 ID 不出现在结果中。
	FindByIDs(ctx context.Context, ids []int64) ([]*models.Node, error)
	// FindNearestACLAncestors 批量查找每个节点沿 parent_id 向上的最近有 ACL 的祖先
	// (含节点自身)。使用单条 WITH RECURSIVE CTE 完成双方言(PG / SQLite >= 3.8.3)
	// 的父链遍历,消除权限计算中逐级 HasAnyACL + FindByID 的 N+1。
	// 返回 map: 节点 ID → 最近 ACL 祖先节点 ID;整条链无 ACL 的节点不在 map 中。
	FindNearestACLAncestors(ctx context.Context, nodeIDs []int64, maxDepth int) (map[int64]int64, error)
	// AggregateMimeUsage 按 MIME 分组聚合文件节点的数量与总大小(单条 GROUP BY,
	// 供 stats filetype/system collector 使用,替代全量扫描)。
	AggregateMimeUsage(ctx context.Context) ([]MimeUsage, error)
	// AggregateByStorage 按 storage_id 分组聚合文件节点的数量与总大小
	// (供 stats storage collector 生成"各存储后端用量",替代全量扫描)。
	AggregateByStorage(ctx context.Context) ([]StorageUsage, error)
	// AggregateExtUsage 按扩展名分组聚合文件节点的数量与总大小
	// (供 stats filetype collector 生成"文件类型分布";ext 统一去点,
	// 空扩展名归入 "unknown")。
	AggregateExtUsage(ctx context.Context) ([]ExtUsage, error)
	// QuarantineNode 病毒隔离:软删除节点、即时返还配额并写安全日志(同一事务);
	// 不写 sc_recycle —— 内容已搬至 .quarantine/,刻意不提供还原入口。
	// 追加方法,不改动既有语义。
	QuarantineNode(ctx context.Context, nodeID int64, virusName, storagePath string) error
	// ListSubtreeByPath 返回 rootPath 子树下的所有子孙节点(不含 rootPath 自身)。
	// indexer 脏子树重同步按路径前缀整树拉取;实现见 (*nodeRepo).ListSubtreeByPath。
	ListSubtreeByPath(ctx context.Context, rootPath string) ([]*models.Node, error)
	// AggregateUploadTrend 按天分组聚合 since 以来新上传文件(仅 is_dir=false)
	// 的数量与总大小,供 stats 趋势图(type=upload)使用。只返回有数据的天。
	AggregateUploadTrend(ctx context.Context, since time.Time) ([]UploadTrendRow, error)
}

// MimeUsage 按 MIME 分组的文件数量与总大小聚合结果。
type MimeUsage struct {
	Mime  string `gorm:"column:mime" json:"mime"`
	Count int64  `gorm:"column:cnt"  json:"count"`
	Bytes int64  `gorm:"column:bytes" json:"bytes"`
}

// StorageUsage 按 storage_id 分组的文件数量与总大小聚合结果。
type StorageUsage struct {
	StorageID string `gorm:"column:storage_id" json:"storageId"`
	Count     int64  `gorm:"column:cnt"         json:"count"`
	Bytes     int64  `gorm:"column:bytes"       json:"bytes"`
}

// ExtUsage 按扩展名分组的文件数量与总大小聚合结果。
type ExtUsage struct {
	Ext   string `gorm:"column:ext"  json:"ext"`
	Count int64  `gorm:"column:cnt"  json:"count"`
	Bytes int64  `gorm:"column:bytes" json:"bytes"`
}

// UploadTrendRow 每日上传量聚合结果(按 created_at 的天分组)。
type UploadTrendRow struct {
	Day   string `gorm:"column:day"   json:"day"`
	Count int64  `gorm:"column:count" json:"count"`
	Bytes int64  `gorm:"column:bytes" json:"bytes"`
}

// nodeRepo 是 NodeRepository 接口的 GORM 实现。
type nodeRepo struct {
	db     *gorm.DB
	driver string // 数据库驱动名: postgres / sqlite
}

// NewNodeRepo 创建 NodeRepository 实例,返回扩展接口 NodeRepositoryExt。
func NewNodeRepo(db *gorm.DB) NodeRepositoryExt {
	return &nodeRepo{
		db:     db,
		driver: db.Dialector.Name(),
	}
}

// conn 返回当前 context 关联的 *gorm.DB(事务或基础连接)。
func (r *nodeRepo) conn(ctx context.Context) *gorm.DB {
	return txFrom(ctx, r.db).WithContext(ctx)
}

// ============================================================================
// 查询方法
// ============================================================================

// FindByID 按 ID 查询单个节点。
func (r *nodeRepo) FindByID(ctx context.Context, id int64) (*models.Node, error) {
	var node models.Node
	if err := r.conn(ctx).First(&node, "id = ?", id).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, gorm.ErrRecordNotFound
		}
		return nil, fmt.Errorf("node_repo: FindByID %d: %w", id, err)
	}
	return &node, nil
}

// FindByIDUnscoped 按 ID 查询单个节点,不过滤软删除行(包含 deleted_at 非空的记录)。
// 供回收站清理(RecycleScanner)等需要访问软删除节点的场景使用。
// 注意:仅新增方法,不改动既有查询逻辑。
func (r *nodeRepo) FindByIDUnscoped(ctx context.Context, id int64) (*models.Node, error) {
	var node models.Node
	if err := r.conn(ctx).Unscoped().First(&node, "id = ?", id).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, gorm.ErrRecordNotFound
		}
		return nil, fmt.Errorf("node_repo: FindByIDUnscoped %d: %w", id, err)
	}
	return &node, nil
}

// FindByPath 按路径查询单个节点。
func (r *nodeRepo) FindByPath(ctx context.Context, path string) (*models.Node, error) {
	var node models.Node
	if err := r.conn(ctx).First(&node, "path = ?", path).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, gorm.ErrRecordNotFound
		}
		return nil, fmt.Errorf("node_repo: FindByPath %s: %w", path, err)
	}
	return &node, nil
}

// FindByParent 按父目录 ID 查询子节点(分页/排序/目录优先)。
// parentID 为 nil 时查询根目录。opts.ShowHidden 为 false 时过滤以 . 开头的隐藏文件。
func (r *nodeRepo) FindByParent(ctx context.Context, parentID *int64, opts ListOptions) ([]*models.Node, int64, error) {
	db := r.conn(ctx).Model(&models.Node{})

	// 父目录条件
	if parentID == nil {
		db = db.Where("parent_id IS NULL")
	} else {
		db = db.Where("parent_id = ?", *parentID)
	}

	// 隐藏文件过滤
	if !opts.ShowHidden {
		db = db.Where("name NOT LIKE ?", ".%")
	}

	// 计算总数
	var total int64
	if err := db.Count(&total).Error; err != nil {
		return nil, 0, fmt.Errorf("node_repo: FindByParent count: %w", err)
	}

	// 排序: 目录优先,然后按指定字段
	orderClause := buildSortClause(opts)
	db = db.Order(orderClause)

	// 分页
	if opts.Page > 0 && opts.PageSize > 0 {
		offset := (opts.Page - 1) * opts.PageSize
		db = db.Offset(offset).Limit(opts.PageSize)
	}

	var nodes []*models.Node
	if err := db.Find(&nodes).Error; err != nil {
		return nil, 0, fmt.Errorf("node_repo: FindByParent query: %w", err)
	}
	return nodes, total, nil
}

// FindBySha256 按 (sha256, storage_id) 查询节点(秒传去重)。
func (r *nodeRepo) FindBySha256(ctx context.Context, sha256 string, storageID string) (*models.Node, error) {
	var node models.Node
	if err := r.conn(ctx).
		First(&node, "sha256 = ? AND storage_id = ?", sha256, storageID).
		Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, gorm.ErrRecordNotFound
		}
		return nil, fmt.Errorf("node_repo: FindBySha256: %w", err)
	}
	return &node, nil
}

// FindChildrenDirs 查询指定父目录下的直接子目录(用于目录树惰性加载)。
func (r *nodeRepo) FindChildrenDirs(ctx context.Context, parentID *int64) ([]*models.Node, error) {
	db := r.conn(ctx).Model(&models.Node{}).Where("is_dir = ?", true)
	if parentID == nil {
		db = db.Where("parent_id IS NULL")
	} else {
		db = db.Where("parent_id = ?", *parentID)
	}
	// 隐藏目录过滤(目录树始终隐藏 . 开头目录)
	db = db.Where("name NOT LIKE ?", ".%")
	var nodes []*models.Node
	if err := db.Order("name ASC").Find(&nodes).Error; err != nil {
		return nil, fmt.Errorf("node_repo: FindChildrenDirs: %w", err)
	}
	return nodes, nil
}

// HasChildDirsBatch 批量检查哪些目录节点含有子目录(用于目录树展开箭头显示)。
// 返回 map: nodeID → true 表示该目录下至少有一个子目录。
func (r *nodeRepo) HasChildDirsBatch(ctx context.Context, ids []int64) (map[int64]bool, error) {
	result := make(map[int64]bool, len(ids))
	if len(ids) == 0 {
		return result, nil
	}
	var parentIDs []int64
	if err := r.conn(ctx).
		Model(&models.Node{}).
		Select("DISTINCT parent_id").
		Where("is_dir = ? AND parent_id IN ?", true, ids).
		Pluck("parent_id", &parentIDs).
		Error; err != nil {
		return nil, fmt.Errorf("node_repo: HasChildDirsBatch: %w", err)
	}
	for _, pid := range parentIDs {
		result[pid] = true
	}
	return result, nil
}

// FindByOwnerID 按所有者 ID 查询节点(分页)。
func (r *nodeRepo) FindByOwnerID(ctx context.Context, ownerID int64, opts ListOptions) ([]*models.Node, int64, error) {
	db := r.conn(ctx).Model(&models.Node{}).Where("owner_id = ?", ownerID)

	var total int64
	if err := db.Count(&total).Error; err != nil {
		return nil, 0, fmt.Errorf("node_repo: FindByOwnerID count: %w", err)
	}

	db = db.Order(buildSortClause(opts))
	if opts.Page > 0 && opts.PageSize > 0 {
		offset := (opts.Page - 1) * opts.PageSize
		db = db.Offset(offset).Limit(opts.PageSize)
	}

	var nodes []*models.Node
	if err := db.Find(&nodes).Error; err != nil {
		return nil, 0, fmt.Errorf("node_repo: FindByOwnerID query: %w", err)
	}
	return nodes, total, nil
}

// FindUpdatedSinceKeyset 以"updated_at + id"键集游标分页拉取 updated_at > since 的
// 节点(仅存活行),供索引增量同步的"存活流"与全量重建使用。
//
// 为什么用键集游标替代 OFFSET 分页:
// 同步期间被并发修改的行会把 updated_at 推到排序末尾,OFFSET 分页的排序位置随之
// 整体位移 —— 已经越过的行会被"挤"到后面而漏读;而游标又推进到本轮开始时间,
// 漏掉的行(updated_at 早于该时间)将永久不再进入同步窗口。
// 键集游标只向前比较 (updated_at, id):已读过的行被修改只会向后移动(最多重复
// 读到,upsert 幂等),未读过的行不可能被跳过。
//
// afterUpdatedAt 传零值表示从 since 之后的第一行开始(不额外收紧游标);
// 后续翻页传入上一批最后一行的 (UpdatedAt, ID)。limit <= 0 时取 500。
func (r *nodeRepo) FindUpdatedSinceKeyset(ctx context.Context, since, afterUpdatedAt time.Time, afterID int64, limit int) ([]*models.Node, error) {
	if limit <= 0 {
		limit = 500
	}
	db := r.conn(ctx).Model(&models.Node{}).
		Where("updated_at > ?", since).
		Where("(updated_at > ? OR (updated_at = ? AND id > ?))", afterUpdatedAt, afterUpdatedAt, afterID).
		Order("updated_at ASC, id ASC").
		Limit(limit)
	var nodes []*models.Node
	if err := db.Find(&nodes).Error; err != nil {
		return nil, fmt.Errorf("node_repo: FindUpdatedSinceKeyset: %w", err)
	}
	return nodes, nil
}

// FindDeletedSinceKeyset 以"deleted_at + id"键集游标分页拉取 since 之后被软删除的
// 节点(Unscoped:含 deleted_at 非空行),供索引增量同步的"删除流"使用。
//
// 为什么与存活流分开成两条查询:
// 软删除只写 deleted_at、不碰 updated_at。若把两种变化合成一条
// `updated_at > ? OR deleted_at > ?` 再按 updated_at 排序,新删除的行会按其**旧的**
// updated_at 排到已读过的位置 —— 键集游标向前推进后再也读不到它,删除永远落不到
// 索引上(正是"已删文件仍能被搜到"的僵尸文档)。两条流各自按自己的时间列排序,
// 才能各自保持单调、各自可安全推进游标。
//
// afterDeletedAt 传零值表示从 since 之后的第一行开始;limit <= 0 时取 500。
func (r *nodeRepo) FindDeletedSinceKeyset(ctx context.Context, since, afterDeletedAt time.Time, afterID int64, limit int) ([]*models.Node, error) {
	if limit <= 0 {
		limit = 500
	}
	db := r.conn(ctx).Unscoped().Model(&models.Node{}).
		Where("deleted_at IS NOT NULL AND deleted_at > ?", since).
		Where("(deleted_at > ? OR (deleted_at = ? AND id > ?))", afterDeletedAt, afterDeletedAt, afterID).
		Order("deleted_at ASC, id ASC").
		Limit(limit)
	var nodes []*models.Node
	if err := db.Find(&nodes).Error; err != nil {
		return nil, fmt.Errorf("node_repo: FindDeletedSinceKeyset: %w", err)
	}
	return nodes, nil
}

// ============================================================================
// 写入方法
// ============================================================================

// Create 创建新节点。
func (r *nodeRepo) Create(ctx context.Context, n *models.Node) error {
	if err := r.conn(ctx).Create(n).Error; err != nil {
		return fmt.Errorf("node_repo: Create: %w", err)
	}
	return nil
}

// Update 定向更新节点的可变元数据字段,而非 Save 全字段。
//
// 覆盖现有全部调用方实际修改的列:
//   - Rename: name, path
//   - Move:   path, parent_id, storage_id, storage_path
//   - 回收站恢复: path, name
//   - 缩略图: has_thumb
//   - WebDAV 覆盖: size_bytes, storage_path, sha256, mime, ext
//
// 相比 Save 全字段,避免覆盖并发变更的 is_dir/owner_id 等未列出列(丢更新)。
// updated_at 由 GORM 自动维护。若新增调用方修改其它列,需同步扩展列清单。
func (r *nodeRepo) Update(ctx context.Context, n *models.Node) error {
	if err := r.conn(ctx).Model(n).
		Select("name", "path", "parent_id", "storage_id", "storage_path",
			"size_bytes", "sha256", "mime", "ext", "has_thumb").
		Updates(n).Error; err != nil {
		return fmt.Errorf("node_repo: Update %d: %w", n.ID, err)
	}
	return nil
}

// Delete 按 ID 软删除节点(设置 deleted_at,GORM 自动处理)。
func (r *nodeRepo) Delete(ctx context.Context, id int64) error {
	if err := r.conn(ctx).Delete(&models.Node{}, "id = ?", id).Error; err != nil {
		return fmt.Errorf("node_repo: Delete %d: %w", id, err)
	}
	return nil
}

// BatchDelete 按 ID 列表批量软删除节点(设置 deleted_at)。
func (r *nodeRepo) BatchDelete(ctx context.Context, ids []int64) error {
	if len(ids) == 0 {
		return nil
	}
	if err := r.conn(ctx).Delete(&models.Node{}, "id IN ?", ids).Error; err != nil {
		return fmt.Errorf("node_repo: BatchDelete: %w", err)
	}
	return nil
}

// Restore 恢复软删除的节点(清除 deleted_at)。
// 使用 Unscoped 绕过 GORM 的软删除过滤,直接清除 deleted_at 字段。
func (r *nodeRepo) Restore(ctx context.Context, id int64) error {
	if err := r.conn(ctx).Unscoped().Model(&models.Node{}).Where("id = ?", id).Update("deleted_at", nil).Error; err != nil {
		return fmt.Errorf("node_repo: Restore %d: %w", id, err)
	}
	return nil
}

// HardDelete 按 ID 物理删除节点(不可恢复)。
// 使用 Unscoped 绕过 GORM 的软删除,直接从表中删除行。
// 供回收站清空(Purge)与过期清理(scanner)时调用,在此之前应先清理存储内容。
//
// 必须先删除指向该节点的分享记录:sc_shares.node_id 引用 sc_nodes(id) 且
// **没有** ON DELETE CASCADE(而版本/ACL/收藏三张子节点表都有),直接硬删
// 节点会被外键拒绝 —— 表现为"彻底删除 500 / 清空回收站后仍有条目残留",
// 且这些条目此后每轮重试都撞同一个外键,永远清不掉。
// 语义上"文件被彻底销毁"时其外链必然失效,因此这里清理是安全的;
// sc_share_visits 经 share_id 级联删除,无需另行处理。
func (r *nodeRepo) HardDelete(ctx context.Context, id int64) error {
	if err := r.conn(ctx).Where("node_id = ?", id).Delete(&models.Share{}).Error; err != nil {
		return fmt.Errorf("node_repo: HardDelete clear shares %d: %w", id, err)
	}
	if err := r.conn(ctx).Unscoped().Delete(&models.Node{}, "id = ?", id).Error; err != nil {
		return fmt.Errorf("node_repo: HardDelete %d: %w", id, err)
	}
	return nil
}

// QuarantineNode 病毒隔离:软删除节点 + 回退属主配额 + 写安全日志,同一事务完成。
//
// 语义要点(与"进回收站"不是一回事,勿混用):
//   - 命中的 blob 已被病毒扫描搬到 .quarantine/<nodeID>,且源对象在引用计数归零后
//     被物理删除(见 tasks/tasks/virus_scan_task.go 的 moveToQuarantine)。
//     因此这里**刻意不写** sc_recycle —— 写了就等于给用户一个"可还原"入口:
//     还原出的节点要么指向已被删除的存储对象(又变成神秘 404),要么在源对象
//     因仍有其他引用而被保留时,把带毒内容重新放回用户空间。隔离是不可逆的。
//   - 不写回收记录,就意味着回收站 Purge 那条退配额路径永远走不到,所以必须在
//     这里直接退配额,否则 used_bytes 被永久占用(用户视角:"病毒文件已经不在了,
//     空间却没回来")。
//
// 幂等:节点不存在、或已被软删除时 RowsAffected==0,既不重复退配额也不重复写
// 安全日志 —— asynq 的重试会重复调用本方法,这条是硬要求。
func (r *nodeRepo) QuarantineNode(ctx context.Context, nodeID int64, virusName, storagePath string) error {
	resource := storagePath
	if len(resource) > 256 {
		resource = resource[:256]
	}
	return r.conn(ctx).Transaction(func(tx *gorm.DB) error {
		// 先取快照:退配额需要 SizeBytes/OwnerID,软删除后也只有 Unscoped 才读得到。
		var node models.Node
		if err := tx.Unscoped().Select("id", "owner_id", "size_bytes").
			Where("id = ?", nodeID).Take(&node).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil // 节点已不存在:视为已处理
			}
			return fmt.Errorf("node_repo: QuarantineNode load node %d: %w", nodeID, err)
		}

		res := tx.Where("deleted_at IS NULL").Delete(&models.Node{}, "id = ?", nodeID)
		if res.Error != nil {
			return fmt.Errorf("node_repo: QuarantineNode delete %d: %w", nodeID, res.Error)
		}
		if res.RowsAffected == 0 {
			// 已软删除过:本次是重试,不再退配额、不再记日志。
			return nil
		}

		if node.SizeBytes > 0 && node.OwnerID > 0 {
			if err := tx.Model(&models.User{}).Where("id = ?", node.OwnerID).
				UpdateColumn("used_bytes", usedBytesDeltaExpr(-node.SizeBytes)).Error; err != nil {
				return fmt.Errorf("node_repo: QuarantineNode refund quota %d: %w", nodeID, err)
			}
		}

		entry := &models.SecurityLog{
			Action:   "virus_quarantine",
			Resource: resource,
			Status:   "blocked",
			Detail:   fmt.Sprintf("file node %d quarantined, virus: %s", nodeID, virusName),
		}
		if err := tx.Create(entry).Error; err != nil {
			return fmt.Errorf("node_repo: QuarantineNode security log %d: %w", nodeID, err)
		}
		return nil
	})
}

// ============================================================================
// 聚合查询
// ============================================================================

// CountByParent 统计指定父目录下的子节点数量。
func (r *nodeRepo) CountByParent(ctx context.Context, parentID *int64) (int64, error) {
	db := r.conn(ctx).Model(&models.Node{})
	if parentID == nil {
		db = db.Where("parent_id IS NULL")
	} else {
		db = db.Where("parent_id = ?", *parentID)
	}
	var count int64
	if err := db.Count(&count).Error; err != nil {
		return 0, fmt.Errorf("node_repo: CountByParent: %w", err)
	}
	return count, nil
}

// SumSizeByParent 统计指定父目录下所有文件的总大小。
func (r *nodeRepo) SumSizeByParent(ctx context.Context, parentID *int64) (int64, error) {
	db := r.conn(ctx).Model(&models.Node{})
	if parentID == nil {
		db = db.Where("parent_id IS NULL")
	} else {
		db = db.Where("parent_id = ?", *parentID)
	}
	var total int64
	// COALESCE 兼容 size_bytes 为 NULL 的情况
	if err := db.Select("COALESCE(SUM(size_bytes), 0)").Scan(&total).Error; err != nil {
		return 0, fmt.Errorf("node_repo: SumSizeByParent: %w", err)
	}
	return total, nil
}

// ============================================================================
// 扩展方法(不在 NodeRepository 接口中,供 service 层通过扩展接口调用)
// ============================================================================

// UpdatePathPrefix 批量更新路径前缀(重命名/移动时更新子树 path)。
// 将所有以 oldPrefix 开头的路径(含 oldPrefix 自身)替换为以 newPrefix 开头。
// 必须在事务中调用。
// LIKE 模式对 oldPrefix 做通配符转义(%、_、\),防止路径中的特殊字符破坏匹配语义。
func (r *nodeRepo) UpdatePathPrefix(ctx context.Context, oldPrefix, newPrefix string) error {
	// path = ? || SUBSTR(path, LENGTH(?) + 1)
	// WHERE path = ? OR path LIKE <escaped> || '/%' ESCAPE '\'
	err := r.conn(ctx).Exec(
		`UPDATE sc_nodes SET path = ? || SUBSTR(path, LENGTH(?) + 1) WHERE path = ? OR path LIKE ? || '/%' ESCAPE '\'`,
		newPrefix, oldPrefix, oldPrefix, escapeLike(oldPrefix),
	).Error
	if err != nil {
		return fmt.Errorf("node_repo: UpdatePathPrefix %s -> %s: %w", oldPrefix, newPrefix, err)
	}
	return nil
}

// Search 全文检索节点。
// PostgreSQL 使用 tsvector 全文索引;SQLite 降级为 LIKE 模糊查询。
// ownerID 用于限制搜索范围为当前用户的文件(权限隔离)。
func (r *nodeRepo) Search(ctx context.Context, query string, ownerID int64, opts ListOptions) ([]*models.Node, int64, error) {
	db := r.conn(ctx).Model(&models.Node{}).Where("owner_id = ?", ownerID)

	keyword := strings.TrimSpace(query)
	if keyword == "" {
		return []*models.Node{}, 0, nil
	}

	if r.driver == "postgres" {
		// PostgreSQL: pg_trgm 三元组 GIN 索引支持任意子串(含中文)的索引检索。
		// 见迁移 000014_pg_trgm_search。ESCAPE 保证用户输入的 % _ \ 被当作字面量。
		db = db.Where("name ILIKE ? ESCAPE '\\'", "%"+escapeLike(keyword)+"%")
	} else {
		// SQLite/其他: LIKE 模糊查询降级(通配符转义 + ESCAPE 子句)
		db = db.Where("name LIKE ? ESCAPE '\\'", "%"+escapeLike(keyword)+"%")
	}

	var total int64
	if err := db.Count(&total).Error; err != nil {
		return nil, 0, fmt.Errorf("node_repo: Search count: %w", err)
	}

	db = db.Order(buildSortClause(opts))
	if opts.Page > 0 && opts.PageSize > 0 {
		offset := (opts.Page - 1) * opts.PageSize
		db = db.Offset(offset).Limit(opts.PageSize)
	}

	var nodes []*models.Node
	if err := db.Find(&nodes).Error; err != nil {
		return nil, 0, fmt.Errorf("node_repo: Search query: %w", err)
	}
	return nodes, total, nil
}

// FindByIDs 按 ID 列表批量查询节点(消除列表场景逐条 FindByID 的 N+1)。
// 返回按 id 升序排列的节点切片,不存在的 ID 不出现在结果中。
func (r *nodeRepo) FindByIDs(ctx context.Context, ids []int64) ([]*models.Node, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	var nodes []*models.Node
	if err := r.conn(ctx).
		Where("id IN ?", ids).
		Order("id ASC").
		Find(&nodes).Error; err != nil {
		return nil, fmt.Errorf("node_repo: FindByIDs: %w", err)
	}
	return nodes, nil
}

// nearestACLQuery 批量查找最近 ACL 祖先的递归 CTE 查询。
// PostgreSQL 与 SQLite(>= 3.8.3) 均支持 WITH RECURSIVE,双方言共用同一 SQL。
// chain 从每个起始节点(含自身,depth=0)沿 parent_id 向上展开;
// 外层 SELECT 仅保留"链上距离最近且存在任意 ACL(用户级或组级)的祖先"。
//
// B2:ACL 只挂目录 —— 两处 EXISTS(... d.is_dir) 把文件节点排除在候选之外。
// 否则挂在文件上的 ACL 会让节点自身成为「最近授权祖先」,目录授权撤销后
// 仍能凭文件级 ACL 放行,破坏默认拒绝。裸列 `d.is_dir` 在 PostgreSQL
// (boolean) 与 SQLite (0/1) 双方言下都可直接作布尔条件,不引入方言分支。
// 存量文件级 ACL 行保留但不参与计算,便于回滚与后续迁移清理。
//
// 递归步:chain 只携带 (node_id, ancestor_id, depth),不含 parent 列——
// 上一版误写为 "JOIN chain c ON n.id = c.parent_id",该列不存在,
// 使所有走到 ACL 继承计算的请求直接报 SQL 错误(owner/admin 短路不触发,
// 因此长期未被发现)。正确做法:从当前祖先 cur 取父节点 p 继续向上。
const nearestACLQuery = `
WITH RECURSIVE chain(node_id, ancestor_id, depth) AS (
    SELECT id, id, 0 FROM sc_nodes WHERE id IN (?)
    UNION ALL
    SELECT c.node_id, p.id, c.depth + 1
    FROM chain c
    JOIN sc_nodes cur ON cur.id = c.ancestor_id
    JOIN sc_nodes p ON p.id = cur.parent_id
    WHERE c.depth < ?
)
SELECT c.node_id AS node_id, c.ancestor_id AS ancestor_id
FROM chain c
WHERE c.depth = (
    SELECT MIN(c2.depth)
    FROM chain c2
    WHERE c2.node_id = c.node_id
      AND EXISTS (SELECT 1 FROM sc_nodes d WHERE d.id = c2.ancestor_id AND d.is_dir)
      AND (EXISTS (SELECT 1 FROM sc_acl_users au WHERE au.node_id = c2.ancestor_id)
        OR EXISTS (SELECT 1 FROM sc_acl_groups ag WHERE ag.node_id = c2.ancestor_id))
)
AND EXISTS (SELECT 1 FROM sc_nodes d WHERE d.id = c.ancestor_id AND d.is_dir)
AND (EXISTS (SELECT 1 FROM sc_acl_users au WHERE au.node_id = c.ancestor_id)
  OR EXISTS (SELECT 1 FROM sc_acl_groups ag WHERE ag.node_id = c.ancestor_id))`

// FindNearestACLAncestors 批量查找每个节点的最近有 ACL 的祖先(含自身)。
// maxDepth 限制链的最大深度(防止异常环导致无限递归),<= 0 时取默认 64。
// 返回 map: 节点 ID → 最近 ACL 祖先节点 ID;无 ACL 祖先的节点不在 map 中。
func (r *nodeRepo) FindNearestACLAncestors(ctx context.Context, nodeIDs []int64, maxDepth int) (map[int64]int64, error) {
	result := make(map[int64]int64, len(nodeIDs))
	if len(nodeIDs) == 0 {
		return result, nil
	}
	if maxDepth <= 0 {
		maxDepth = 64
	}

	var rows []struct {
		NodeID     int64 `gorm:"column:node_id"`
		AncestorID int64 `gorm:"column:ancestor_id"`
	}
	if err := r.conn(ctx).Raw(nearestACLQuery, nodeIDs, maxDepth).Scan(&rows).Error; err != nil {
		return nil, fmt.Errorf("node_repo: FindNearestACLAncestors: %w", err)
	}
	for _, row := range rows {
		result[row.NodeID] = row.AncestorID
	}
	return result, nil
}

// AggregateMimeUsage 按 MIME 分组聚合文件节点的数量与总大小(仅 is_dir=false)。
// 单条 GROUP BY 查询替代全量逐行扫描,供 stats collectors 使用。
// mime 为 NULL 时归入空字符串。
func (r *nodeRepo) AggregateMimeUsage(ctx context.Context) ([]MimeUsage, error) {
	var rows []MimeUsage
	if err := r.conn(ctx).
		Model(&models.Node{}).
		Select("COALESCE(mime, '') AS mime, COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS bytes").
		Where("is_dir = ?", false).
		Group("mime").
		Scan(&rows).Error; err != nil {
		return nil, fmt.Errorf("node_repo: AggregateMimeUsage: %w", err)
	}
	return rows, nil
}

// AggregateByStorage 按 storage_id 分组聚合文件节点的数量与总大小(仅 is_dir=false)。
// 与 AggregateMimeUsage 同口径:单条 GROUP BY,供 stats storage collector 使用。
func (r *nodeRepo) AggregateByStorage(ctx context.Context) ([]StorageUsage, error) {
	var rows []StorageUsage
	if err := r.conn(ctx).
		Model(&models.Node{}).
		Select("storage_id, COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS bytes").
		Where("is_dir = ?", false).
		Group("storage_id").
		Scan(&rows).Error; err != nil {
		return nil, fmt.Errorf("node_repo: AggregateByStorage: %w", err)
	}
	return rows, nil
}

// AggregateExtUsage 按扩展名分组聚合文件节点的数量与总大小(仅 is_dir=false)。
// 落库的 ext 可能带前导点(pkgpath.Ext 口径),这里统一去点;NULL/空串归入
// "unknown",让"无扩展名文件"在分布图中可见而不是被静默丢弃。
func (r *nodeRepo) AggregateExtUsage(ctx context.Context) ([]ExtUsage, error) {
	var rows []ExtUsage
	extExpr := "COALESCE(NULLIF(LTRIM(COALESCE(ext, ''), '.'), ''), 'unknown')"
	if err := r.conn(ctx).
		Model(&models.Node{}).
		Select(extExpr+" AS ext, COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS bytes").
		Where("is_dir = ?", false).
		Group(extExpr).
		Scan(&rows).Error; err != nil {
		return nil, fmt.Errorf("node_repo: AggregateExtUsage: %w", err)
	}
	return rows, nil
}

// AggregateUploadTrend 按 created_at 的天分组聚合新建文件的数量与总大小。
//
// 与 AggregateExtUsage 同口径(只算 is_dir=false),差别只是分组键换成"天"。
// 用 created_at 而非 updated_at:趋势图表达的是"新增量",改写文件不算新增。
// 缺口(某天无上传)不在这里补 —— SQL 侧补零要拼日历表,而前端需要的是连续
// 时间轴,这个语义放在 stats 侧统一处理更清楚。
func (r *nodeRepo) AggregateUploadTrend(ctx context.Context, since time.Time) ([]UploadTrendRow, error) {
	expr := dayGroupExpr(r.driver)
	var rows []UploadTrendRow
	if err := r.conn(ctx).
		Model(&models.Node{}).
		Select(expr+" AS day, COUNT(*) AS count, COALESCE(SUM(size_bytes), 0) AS bytes").
		Where("is_dir = ? AND created_at >= ?", false, since).
		Group(expr).
		Order("day").
		Scan(&rows).Error; err != nil {
		return nil, fmt.Errorf("node_repo: AggregateUploadTrend: %w", err)
	}
	return rows, nil
}

// ListSubtreeByPath 返回 rootPath 子树下的所有子孙节点(不含 rootPath 自身)。
// 单条 `path LIKE '<escaped root>/%'` 查询替代逐层 FindByParent 的 N+1,
// 供 zip 打包 / 目录软删除等需要整棵子树的场景使用。
// 调用方在内存中按 parent_id 组树或直接使用平铺结果。
func (r *nodeRepo) ListSubtreeByPath(ctx context.Context, rootPath string) ([]*models.Node, error) {
	// rootPath="/" 时 prefix 为空,pattern 为 "/%",匹配所有绝对路径(即全局根子树)。
	prefix := strings.TrimSuffix(rootPath, "/")
	pattern := escapeLike(prefix) + "/%"

	var nodes []*models.Node
	if err := r.conn(ctx).
		Where(`path LIKE ? ESCAPE '\'`, pattern).
		Order("path ASC").
		Find(&nodes).Error; err != nil {
		return nil, fmt.Errorf("node_repo: ListSubtreeByPath %s: %w", rootPath, err)
	}
	return nodes, nil
}

// ============================================================================
// 辅助函数
// ============================================================================

// buildSortClause 构造排序 SQL 子句:目录优先 + 指定字段。
func buildSortClause(opts ListOptions) string {
	sort := opts.Sort
	if sort == "" {
		sort = "name"
	}
	// 白名单校验,防 SQL 注入。前端传入 name/size/time,
	// 映射到数据库列名。
	var sortCol string
	switch sort {
	case "name":
		sortCol = "name"
	case "size", "size_bytes":
		sortCol = "size_bytes"
	case "time", "updated_at":
		sortCol = "updated_at"
	default:
		sortCol = "name"
	}

	order := strings.ToLower(opts.Order)
	if order != "asc" && order != "desc" {
		order = "asc"
	}

	// 目录优先(is_dir DESC),然后按指定字段
	return fmt.Sprintf("is_dir DESC, %s %s", sortCol, order)
}

// escapeLike 转义 LIKE 模式中的通配符与转义符,配合 `ESCAPE '\'` 使用。
func escapeLike(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `%`, `\%`)
	s = strings.ReplaceAll(s, `_`, `\_`)
	return s
}
