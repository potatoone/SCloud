// Package repository 的 RecycleRepository GORM 实现。
//
// recycle_repo.go 实现 sc_recycle 表的 CRUD,包括:
//   - 按 ID 查询回收站记录
//   - 按用户分页查询回收站列表
//   - 创建回收站记录(软删除时写入)
//   - 删除回收站记录(还原/彻底删除后清理)
//   - 查询过期记录(供定时清理任务使用)
package repository

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"time"

	"gorm.io/gorm"

	"scloud/internal/models"
)

// ============================================================================
// recycleRepo — RecycleRepository 实现
// ============================================================================

// recycleRepo 是 RecycleRepository 接口的 GORM 实现。
type recycleRepo struct {
	db *gorm.DB
}

// NewRecycleRepo 创建 RecycleRepository 实例。
func NewRecycleRepo(db *gorm.DB) RecycleRepository {
	return &recycleRepo{db: db}
}

// conn 返回当前 context 关联的 *gorm.DB(事务或基础连接)。
func (r *recycleRepo) conn(ctx context.Context) *gorm.DB {
	return txFrom(ctx, r.db).WithContext(ctx)
}

// ============================================================================
// 查询方法
// ============================================================================

// FindByID 按 ID 查询单个回收站记录。
func (r *recycleRepo) FindByID(ctx context.Context, id int64) (*models.Recycle, error) {
	var recycle models.Recycle
	if err := r.conn(ctx).First(&recycle, "id = ?", id).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, gorm.ErrRecordNotFound
		}
		return nil, fmt.Errorf("recycle_repo: FindByID %d: %w", id, err)
	}
	return &recycle, nil
}

// FindByUserID 分页查询与指定用户相关的回收站记录(按删除时间倒序)。
//
// 归属口径为并集:删除者(deleted_by)与资源属主(owner_id)都算相关。
// 只按 deleted_by 的场景缺陷:共享空间里"A 删掉 B 的文件"会让回收记录只出现在
// A 的回收站,B 既看不到也还原不了自己被删的文件,却仍被占用配额;反过来 A 的
// 回收站里躺着别人的文件,她 purge 掉动的是 B 的配额。
//
// 为什么不用 `deleted_by = ? OR owner_id = ?`(R8 性能 #4):
// 该 OR 谓词无法命中单列索引,EXPLAIN 实测为 Seq Scan;再叠加 deleted_at 排序
// 就是"整表扫描 + 全量排序",随删除量线性恶化。这里把它改写成 OR → UNION 的
// 等价形式:两支各自走 (归属列, deleted_at DESC, id DESC) 复合索引取前
// offset+limit 行,再在内存里合并去重 —— 两支各自的前 K 行足以覆盖整体的前 K 行,
// 因此分页结果与单条 OR 查询一致(平局改由 id 兜底,比原先的无序平局更稳定)。
// total 走三支索引计数(见 countByUser),不再对 OR 谓词做全表 COUNT。
func (r *recycleRepo) FindByUserID(ctx context.Context, userID int64, opts ListOptions) ([]*models.Recycle, int64, error) {
	total, err := r.countByUser(ctx, userID)
	if err != nil {
		return nil, 0, err
	}

	offset := 0
	fetch := 0 // fetch = 0 表示不分页,取全部匹配行
	if opts.Page > 0 && opts.PageSize > 0 {
		offset = (opts.Page - 1) * opts.PageSize
		fetch = offset + opts.PageSize
	}

	byDeleter, err := r.findRecycleBranch(ctx, "deleted_by", userID, fetch)
	if err != nil {
		return nil, 0, err
	}
	byOwner, err := r.findRecycleBranch(ctx, "owner_id", userID, fetch)
	if err != nil {
		return nil, 0, err
	}

	records := mergeRecycleBranches(byDeleter, byOwner)
	if offset > 0 {
		if offset >= len(records) {
			return []*models.Recycle{}, total, nil
		}
		records = records[offset:]
	}
	if opts.PageSize > 0 && len(records) > opts.PageSize {
		records = records[:opts.PageSize]
	}
	return records, total, nil
}

// countByUser 统计"删除者 ∪ 属主"的去重条数(并集口径)。
// 两支计数相加再减去交集:三条 COUNT 各自走复合索引前缀,避免对 OR 谓词
// 做全表扫描计数,也不需要 COUNT(DISTINCT)/UNION 子查询的去重开销 ——
// 两条谓词同时命中的行(用户删除自己的文件)恰恰是最常见的形态。
func (r *recycleRepo) countByUser(ctx context.Context, userID int64) (int64, error) {
	count := func(where string, args ...any) (int64, error) {
		var n int64
		if err := r.conn(ctx).Model(&models.Recycle{}).Where(where, args...).Count(&n).Error; err != nil {
			return 0, err
		}
		return n, nil
	}

	deletedBy, err := count("deleted_by = ?", userID)
	if err != nil {
		return 0, fmt.Errorf("recycle_repo: FindByUserID count deleted_by: %w", err)
	}
	owner, err := count("owner_id = ?", userID)
	if err != nil {
		return 0, fmt.Errorf("recycle_repo: FindByUserID count owner_id: %w", err)
	}
	both, err := count("deleted_by = ? AND owner_id = ?", userID, userID)
	if err != nil {
		return 0, fmt.Errorf("recycle_repo: FindByUserID count intersection: %w", err)
	}
	return deletedBy + owner - both, nil
}

// findRecycleBranch 取并集口径中的一支,按删除时间倒序返回前 limit 行
// (limit <= 0 表示取全部)。column 只接受本文件内的字面列名(deleted_by /
// owner_id),不做外部输入拼接。
func (r *recycleRepo) findRecycleBranch(ctx context.Context, column string, userID int64, limit int) ([]*models.Recycle, error) {
	q := r.conn(ctx).Model(&models.Recycle{}).
		Where(fmt.Sprintf("%s = ?", column), userID).
		Order("deleted_at DESC, id DESC")
	if limit > 0 {
		q = q.Limit(limit)
	}
	var records []*models.Recycle
	if err := q.Find(&records).Error; err != nil {
		return nil, fmt.Errorf("recycle_repo: FindByUserID branch %s: %w", column, err)
	}
	return records, nil
}

// mergeRecycleBranches 合并两支结果:按 id 去重(一行可同时命中被删除者与属主
// 两条谓词),并按 (deleted_at, id) 倒序排列 —— 与单条 `ORDER BY deleted_at DESC`
// 的语义一致,平局时以 id 兜底保证分页稳定。
func mergeRecycleBranches(branches ...[]*models.Recycle) []*models.Recycle {
	seen := make(map[int64]struct{}, 16)
	out := make([]*models.Recycle, 0, 16)
	for _, branch := range branches {
		for _, rec := range branch {
			if rec == nil {
				continue
			}
			if _, ok := seen[rec.ID]; ok {
				continue
			}
			seen[rec.ID] = struct{}{}
			out = append(out, rec)
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if !out[i].DeletedAt.Equal(out[j].DeletedAt) {
			return out[i].DeletedAt.After(out[j].DeletedAt)
		}
		return out[i].ID > out[j].ID
	})
	return out
}

// AdminRecycleRow 管理端全站回收站行:回收记录 + 属主用户名。
// 内嵌 models.Recycle 由 GORM 平铺映射 sc_recycle.* 列;owner_name 来自 JOIN。
type AdminRecycleRow struct {
	models.Recycle
	OwnerName string `gorm:"column:owner_name"`
}

// FindAllAdmin 全站回收站分页查询(不限属主/删除者),供管理后台使用。
// keyword 非空时模糊匹配 name/path;按删除时间倒序。附带属主用户名。
//
// 与 FindByUserID 的区别:后者按"删除者 ∪ 属主"过滤(用户自助视角),
// 本方法面向管理员,必须能看到全站所有条目,否则"谁删了什么"无从追查。
func (r *recycleRepo) FindAllAdmin(ctx context.Context, keyword string, opts ListOptions) ([]*AdminRecycleRow, int64, error) {
	// 计数与取数分开构造:JOIN 只影响取数(需要 owner_name),计数走单表更快。
	countQ := r.conn(ctx).Model(&models.Recycle{})
	if keyword != "" {
		like := "%" + keyword + "%"
		countQ = countQ.Where("name LIKE ? OR path LIKE ?", like, like)
	}
	var total int64
	if err := countQ.Count(&total).Error; err != nil {
		return nil, 0, fmt.Errorf("recycle_repo: FindAllAdmin count: %w", err)
	}

	q := r.conn(ctx).Model(&models.Recycle{}).
		Select("sc_recycle.*, COALESCE(u.username, '') AS owner_name").
		Joins("LEFT JOIN sc_users u ON u.id = sc_recycle.owner_id")
	if keyword != "" {
		like := "%" + keyword + "%"
		q = q.Where("sc_recycle.name LIKE ? OR sc_recycle.path LIKE ?", like, like)
	}

	q = q.Order("sc_recycle.deleted_at DESC")
	if opts.Page > 0 && opts.PageSize > 0 {
		q = q.Offset((opts.Page - 1) * opts.PageSize).Limit(opts.PageSize)
	}

	var rows []*AdminRecycleRow
	if err := q.Scan(&rows).Error; err != nil {
		return nil, 0, fmt.Errorf("recycle_repo: FindAllAdmin query: %w", err)
	}
	return rows, total, nil
}

// FindExpired 查询已过期的回收站记录(expire_at < before),最多返回 limit 条
// (limit <= 0 表示不限制)。供 scanner / PurgeExpired 分批清理时调用。
func (r *recycleRepo) FindExpired(ctx context.Context, before time.Time, limit int) ([]*models.Recycle, error) {
	db := r.conn(ctx).
		Where("expire_at IS NOT NULL AND expire_at < ?", before)
	if limit > 0 {
		db = db.Limit(limit)
	}
	var records []*models.Recycle
	if err := db.Find(&records).Error; err != nil {
		return nil, fmt.Errorf("recycle_repo: FindExpired: %w", err)
	}
	return records, nil
}

// AggregateAll 聚合全部回收站记录的数量与总大小(单条 SQL,不载入明细)。
// 供系统统计使用;口径为"全部回收项"而非"已过期项"(见接口注释 K20)。
func (r *recycleRepo) AggregateAll(ctx context.Context) (int64, int64, error) {
	var row struct {
		Count int64
		Bytes int64
	}
	err := r.conn(ctx).Model(&models.Recycle{}).
		Select("COUNT(*) AS count, COALESCE(SUM(size_bytes), 0) AS bytes").
		Scan(&row).Error
	if err != nil {
		return 0, 0, fmt.Errorf("recycle_repo: AggregateAll: %w", err)
	}
	return row.Count, row.Bytes, nil
}

// CountBlobReferences 统计引用指定 (storageID, storagePath) 的全部引用数(合并口径):
//   - sc_nodes:Unscoped(含软删节点)——回收站保留期内的节点是"可恢复的真实引用",
//     默认 scope 会漏算它们,导致"同内容两条记录都进回收站→彻底删除一条→
//     blob 被误删→另一条还原后 404"的数据丢失(H2 类缺陷);
//   - sc_node_versions:历史版本引用(该表无 storage_id 列,按 node_id 关联
//     sc_nodes 取所属后端);
//   - sc_recycle:其他回收站记录的快照引用(还原需要 blob 存在)。
//
// storageID 参与匹配的理由:blob 路径是内容寻址的(blobs/<sha[:2]>/<sha>),
// 同一个路径字符串在不同存储后端上代表**两个不同的对象**。只按 storage_path 计数时,
// 另一后端上的同名路径会被当成本后端的引用 → 对象永远无法回收(存储泄漏,
// 多后端部署下持续放大)。传空 storageID 表示不做后端过滤(兼容调用方未知后端的情况)。
//
// storage_id 为 NULL/空串的历史行(迁移 000007 之前写入的回收记录)按"可能属于本后端"
// 计入:方向上宁可多保留一个孤儿对象(可被 BlobGC 回收),也不能误删仍需还原的内容。
//
// excludeNodeID:调用方即将解除引用的节点 ID(如 Purge 的 HardDelete 目标),
// 从节点计数中排除,否则自身引用会让计数永不为 0。传 0 表示不排除。
//
// 返回 refs > 0 时不得物理删除 blob,否则会导致共享同一 blob 的其他文件 404。
// 计数失败(非 nil err)时调用方必须保守跳过删除(孤儿 blob 交给 BlobGC 兜底)。
func (r *recycleRepo) CountBlobReferences(ctx context.Context, storageID, storagePath string, excludeNodeID int64) (refs int64, err error) {
	nodeQ := withStorageMatch(
		r.conn(ctx).Unscoped().Model(&models.Node{}).Where("storage_path = ?", storagePath),
		"storage_id", storageID)
	if excludeNodeID > 0 {
		nodeQ = nodeQ.Where("id != ?", excludeNodeID)
	}
	var nodeRefs int64
	if err = nodeQ.Count(&nodeRefs).Error; err != nil {
		return 0, fmt.Errorf("recycle_repo: CountBlobReferences nodes: %w", err)
	}

	// 版本表没有 storage_id 列:JOIN sc_nodes 取所属后端。显式表名(而非 Model)
	// 是为了绕过 GORM 软删 scope —— 软删节点的历史版本仍是真实引用。
	verQ := withStorageMatch(
		r.conn(ctx).Table("sc_node_versions AS v").
			Joins("JOIN sc_nodes AS n ON n.id = v.node_id").
			Where("v.storage_path = ?", storagePath),
		"n.storage_id", storageID)
	var verRefs int64
	if err = verQ.Count(&verRefs).Error; err != nil {
		return 0, fmt.Errorf("recycle_repo: CountBlobReferences versions: %w", err)
	}

	// 其他回收站记录(调用方应先删除自身记录或自行排除,避免把自己算作引用)。
	recQ := withStorageMatch(
		r.conn(ctx).Model(&models.Recycle{}).Where("storage_path = ?", storagePath),
		"storage_id", storageID)
	var recRefs int64
	if err = recQ.Count(&recRefs).Error; err != nil {
		return 0, fmt.Errorf("recycle_repo: CountBlobReferences recycles: %w", err)
	}
	refs = nodeRefs + verRefs + recRefs
	return refs, nil
}

// withStorageMatch 追加"该行属于指定存储后端"的过滤条件。
//
// 两个细节:
//   - storageID 为空表示调用方不确定后端(如历史调用点),此时不过滤,保持旧口径;
//   - storage_id 为 NULL/空串的历史行(迁移 000007 之前的回收记录)一并计入 ——
//     宁可多保留一个孤儿对象(BlobGC 会回收),也不能漏算引用导致误删待还原内容。
//
// column 只接受本文件内的字面列名(或 JOIN 别名),不做外部输入拼接。
func withStorageMatch(q *gorm.DB, column, storageID string) *gorm.DB {
	if storageID == "" {
		return q
	}
	// cond 中只有一个占位符 `?`:"IS NULL" 与 "= ''" 都是 SQL 字面量,不需要
	// 绑定参数。此前这里按三段各传一次 storageID,多出的两个参数并未出现在
	// SQL 里,pgx 仍会把它们一起发给 PostgreSQL,服务端无法推断其类型而报
	//   ERROR: could not determine data type of parameter $N
	// 该错误会把所在事务整体标记为 aborted,使 Purge(彻底删除)事务中后续的
	// DELETE FROM sc_nodes 连带失败 —— 表现为"彻底删除 500 / 清空回收站
	// purged=0"。绑定参数个数必须与占位符个数严格一致。
	cond := fmt.Sprintf("(%s = ? OR %s IS NULL OR %s = '')", column, column, column)
	return q.Where(cond, storageID)
}

// FindByPathPrefix 查找路径以指定前缀开头的回收记录(含前缀自身和所有子路径)。
// 用于目录删除后子树恢复时查找所有子节点的回收记录。
// LIKE 模式对前缀做通配符转义(%、_、\)+ ESCAPE 子句,
// 防止路径中的特殊字符破坏匹配语义(与 node_repo escapeLike 先例一致)。
func (r *recycleRepo) FindByPathPrefix(ctx context.Context, pathPrefix string) ([]*models.Recycle, error) {
	var records []*models.Recycle
	if err := r.conn(ctx).
		Where("path = ? OR path LIKE ? ESCAPE '\\'", pathPrefix, escapeLike(pathPrefix)+"/%").
		Find(&records).Error; err != nil {
		return nil, fmt.Errorf("recycle_repo: FindByPathPrefix: %w", err)
	}
	return records, nil
}

// ============================================================================
// 写入方法
// ============================================================================

// Create 创建回收站记录。
func (r *recycleRepo) Create(ctx context.Context, rec *models.Recycle) error {
	if err := r.conn(ctx).Create(rec).Error; err != nil {
		return fmt.Errorf("recycle_repo: Create: %w", err)
	}
	return nil
}

// Delete 按 ID 删除回收站记录(还原或彻底删除后清理)。
// 返回实际影响行数:Purge 用它做并发幂等控制(仅影响 1 行才退配额),
// 其余路径(还原/Restore)忽略返回值。
func (r *recycleRepo) Delete(ctx context.Context, id int64) (int64, error) {
	res := r.conn(ctx).Delete(&models.Recycle{}, "id = ?", id)
	if res.Error != nil {
		return 0, fmt.Errorf("recycle_repo: Delete %d: %w", id, res.Error)
	}
	return res.RowsAffected, nil
}

// DeleteByNodeIDs 按节点 ID 列表批量删除回收记录。
// 用于子树还原后批量清理子节点的回收记录。
func (r *recycleRepo) DeleteByNodeIDs(ctx context.Context, nodeIDs []int64) error {
	if len(nodeIDs) == 0 {
		return nil
	}
	if err := r.conn(ctx).Delete(&models.Recycle{}, "node_id IN ?", nodeIDs).Error; err != nil {
		return fmt.Errorf("recycle_repo: DeleteByNodeIDs: %w", err)
	}
	return nil
}
