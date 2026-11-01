// Package repository 的 ShareRepository GORM 实现。
//
// share_repo.go 实现 sc_shares / sc_share_visits 表的 CRUD,包括:
//   - 分享记录的创建/查询/更新/删除
//   - 按 token 查询公开分享
//   - 按 owner 分页查询用户的分享列表
//   - 下载次数原子递增
//   - 访问记录写入
//   - 过期分享批量查询(供定时清理任务使用)
package repository

import (
	"context"
	"errors"
	"fmt"
	"time"

	"gorm.io/gorm"

	"scloud/internal/models"
	"scloud/internal/pkg/id"
)

// ============================================================================
// shareRepo — ShareRepository 实现
// ============================================================================

// shareRepo 是 ShareRepository 接口的 GORM 实现。
type shareRepo struct {
	db *gorm.DB
}

// NewShareRepo 创建 ShareRepository 实例。
func NewShareRepo(db *gorm.DB) ShareRepository {
	return &shareRepo{db: db}
}

// conn 返回当前 context 关联的 *gorm.DB(事务或基础连接)。
func (r *shareRepo) conn(ctx context.Context) *gorm.DB {
	return txFrom(ctx, r.db).WithContext(ctx)
}

// ============================================================================
// 查询方法
// ============================================================================

// FindByID 按 ID 查询单个分享记录。
func (r *shareRepo) FindByID(ctx context.Context, id int64) (*models.Share, error) {
	var share models.Share
	if err := r.conn(ctx).First(&share, "id = ?", id).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, gorm.ErrRecordNotFound
		}
		return nil, fmt.Errorf("share_repo: FindByID %d: %w", id, err)
	}
	return &share, nil
}

// FindByToken 按 token 查询分享记录(公开访问入口)。
func (r *shareRepo) FindByToken(ctx context.Context, token string) (*models.Share, error) {
	var share models.Share
	if err := r.conn(ctx).First(&share, "token = ?", token).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, gorm.ErrRecordNotFound
		}
		return nil, fmt.Errorf("share_repo: FindByToken: %w", err)
	}
	return &share, nil
}

// ============================================================================
// 分享列表筛选
// ============================================================================

// 分享状态取值(供 ShareListFilter.Status 使用)。
// 三者互斥且并集为全集,便于前端按"有效 / 已过期 / 已达上限"分档查看。
const (
	// ShareStatusActive 未过期且下载次数未用尽。
	ShareStatusActive = "active"
	// ShareStatusExpired 已过期(与下载次数无关)。
	ShareStatusExpired = "expired"
	// ShareStatusExhausted 未过期但下载次数已达上限。
	ShareStatusExhausted = "exhausted"
)

// ValidShareStatus 判断状态筛选值是否合法。
// 非法值必须由调用方拒绝而非静默忽略:静默忽略会让调用者以为筛选生效了,
// 实际拿到的是未筛选的全量列表 —— 在"排查哪些链接还在生效"的场景下,
// 这等于给出一个错误的审计结论。
func ValidShareStatus(s string) bool {
	switch s {
	case "", ShareStatusActive, ShareStatusExpired, ShareStatusExhausted:
		return true
	}
	return false
}

// ShareListFilter 分享列表查询条件。零值字段表示不限制。
type ShareListFilter struct {
	// OwnerID 属主筛选;0 表示不限属主(仅管理端全站查询使用)。
	OwnerID int64
	// Keyword 模糊匹配备注或分享节点路径(大小写由数据库缺省行为决定)。
	Keyword string
	// HasPassword 密码保护筛选;nil 表示不限。
	HasPassword *bool
	// Status 状态筛选,取值见 ShareStatus* 常量;空串表示不限。
	Status string
	// CreatedFrom 创建时间下界(闭区间);nil 表示不限。
	CreatedFrom *time.Time
	// CreatedTo 创建时间上界(开区间);nil 表示不限。
	CreatedTo *time.Time
	Page      int
	PageSize  int
}

// ListShares 按条件分页查询分享列表(创建时间倒序)。
func (r *shareRepo) ListShares(ctx context.Context, f ShareListFilter) ([]*models.Share, int64, error) {
	db := r.conn(ctx).Model(&models.Share{})

	// 全部条件都带 sc_shares. 前缀:关键词筛选会 JOIN sc_nodes,
	// 而两表都有 id / created_at 等同名列,不加前缀会触发列名歧义。
	if f.OwnerID > 0 {
		db = db.Where("sc_shares.owner_id = ?", f.OwnerID)
	}

	if f.Keyword != "" {
		// 备注与分享路径一起匹配:排查一条链接时,这两种线索都可能被用来检索。
		// LEFT JOIN 而非 INNER JOIN —— 节点已被删除的"僵尸分享"同样要能被查到,
		// 否则管理员无从发现并清理它。
		db = db.Joins("LEFT JOIN sc_nodes AS sn ON sn.id = sc_shares.node_id")
		like := "%" + escapeLike(f.Keyword) + "%"
		db = db.Where("sc_shares.remark LIKE ? ESCAPE '\\' OR sn.path LIKE ? ESCAPE '\\'", like, like)
	}

	if f.HasPassword != nil {
		if *f.HasPassword {
			db = db.Where("sc_shares.password IS NOT NULL AND sc_shares.password <> ''")
		} else {
			db = db.Where("sc_shares.password IS NULL OR sc_shares.password = ''")
		}
	}

	now := time.Now()
	switch f.Status {
	case ShareStatusExpired:
		db = db.Where("sc_shares.expire_at IS NOT NULL AND sc_shares.expire_at <= ?", now)
	case ShareStatusExhausted:
		db = db.Where("(sc_shares.expire_at IS NULL OR sc_shares.expire_at > ?)", now).
			Where("sc_shares.max_downloads IS NOT NULL AND sc_shares.downloads >= sc_shares.max_downloads")
	case ShareStatusActive:
		db = db.Where("(sc_shares.expire_at IS NULL OR sc_shares.expire_at > ?)", now).
			Where("(sc_shares.max_downloads IS NULL OR sc_shares.downloads < sc_shares.max_downloads)")
	}

	if f.CreatedFrom != nil {
		db = db.Where("sc_shares.created_at >= ?", *f.CreatedFrom)
	}
	if f.CreatedTo != nil {
		db = db.Where("sc_shares.created_at < ?", *f.CreatedTo)
	}

	var total int64
	if err := db.Count(&total).Error; err != nil {
		return nil, 0, fmt.Errorf("share_repo: ListShares count: %w", err)
	}

	db = db.Order("sc_shares.created_at DESC")
	if f.Page > 0 && f.PageSize > 0 {
		offset := (f.Page - 1) * f.PageSize
		db = db.Offset(offset).Limit(f.PageSize)
	}

	var shares []*models.Share
	if err := db.Find(&shares).Error; err != nil {
		return nil, 0, fmt.Errorf("share_repo: ListShares query: %w", err)
	}
	return shares, total, nil
}

// ============================================================================
// 写入方法
// ============================================================================

// Create 创建分享记录。若 ID 未设置则自动生成 Snowflake ID。
func (r *shareRepo) Create(ctx context.Context, s *models.Share) error {
	if s.ID == 0 {
		newID, err := id.Next()
		if err != nil {
			return fmt.Errorf("share_repo: generate id: %w", err)
		}
		s.ID = newID
	}
	if err := r.conn(ctx).Create(s).Error; err != nil {
		return fmt.Errorf("share_repo: Create: %w", err)
	}
	return nil
}

// Update 定向更新分享的可变字段(remark / password / expire_at / max_downloads),
// 而非 Save 全字段。
//
// 调用方 share_service.Update 只修改这四个字段;Save 会把整行写回,可能覆盖
// 并发的 Downloads 原子自增(丢更新)。Select + Updates 会包含零值字段——
// password/expire_at/max_downloads 为 nil 指针时写 NULL,正好对应
// "取消密码/清除下载限制"语义。若新增可变字段需同步扩展列清单。
func (r *shareRepo) Update(ctx context.Context, s *models.Share) error {
	if err := r.conn(ctx).Model(s).
		Select("remark", "password", "expire_at", "max_downloads").
		Updates(s).Error; err != nil {
		return fmt.Errorf("share_repo: Update %d: %w", s.ID, err)
	}
	return nil
}

// Delete 按 ID 删除分享记录(token 立即失效)。
func (r *shareRepo) Delete(ctx context.Context, id int64) error {
	if err := r.conn(ctx).Delete(&models.Share{}, "id = ?", id).Error; err != nil {
		return fmt.Errorf("share_repo: Delete %d: %w", id, err)
	}
	return nil
}

// IncrementDownloads 原子递增分享的下载次数。
// 使用 UPDATE ... SET downloads = downloads + 1 避免并发竞争。
func (r *shareRepo) IncrementDownloads(ctx context.Context, id int64) error {
	result := r.conn(ctx).
		Model(&models.Share{}).
		Where("id = ?", id).
		UpdateColumn("downloads", gorm.Expr("downloads + 1"))
	if result.Error != nil {
		return fmt.Errorf("share_repo: IncrementDownloads %d: %w", id, result.Error)
	}
	return nil
}

// IncrementDownloadsIfAllowed 原子条件递增分享的下载次数:
// 仅当未设限额(max_downloads IS NULL)或 downloads < max_downloads 时递增,
// 通过 RowsAffected 判断是否实际递增,避免"读-判断-后加"的并发竞争。
func (r *shareRepo) IncrementDownloadsIfAllowed(ctx context.Context, id int64) (bool, error) {
	result := r.conn(ctx).
		Model(&models.Share{}).
		Where("id = ? AND (max_downloads IS NULL OR downloads < max_downloads)", id).
		UpdateColumn("downloads", gorm.Expr("downloads + 1"))
	if result.Error != nil {
		return false, fmt.Errorf("share_repo: IncrementDownloadsIfAllowed %d: %w", id, result.Error)
	}
	return result.RowsAffected > 0, nil
}

// CreateVisit 写入一条分享访问记录。
func (r *shareRepo) CreateVisit(ctx context.Context, v *models.ShareVisit) error {
	if v.ID == 0 {
		newID, err := id.Next()
		if err != nil {
			return fmt.Errorf("share_repo: generate visit id: %w", err)
		}
		v.ID = newID
	}
	if err := r.conn(ctx).Create(v).Error; err != nil {
		return fmt.Errorf("share_repo: CreateVisit: %w", err)
	}
	return nil
}

// CountActive 统计"有效分享"数量:expire_at 为空表示永久有效,
// 或 expire_at 晚于当前时间表示尚未过期。
// 供 stats system collector 填充 ActiveShares 指标。
func (r *shareRepo) CountActive(ctx context.Context) (int64, error) {
	var count int64
	if err := r.conn(ctx).
		Model(&models.Share{}).
		Where("expire_at IS NULL OR expire_at > ?", time.Now()).
		Count(&count).Error; err != nil {
		return 0, fmt.Errorf("share_repo: CountActive: %w", err)
	}
	return count, nil
}

// ============================================================================
// 扩展方法(不在 ShareRepository 接口中,供定时清理任务通过局部接口调用)
// ============================================================================

// FindExpired 查询已过期的分享记录(expire_at < before),最多返回 limit 条。
// 供 cleanup_task / scanner 清理过期分享时调用。
func (r *shareRepo) FindExpired(ctx context.Context, before time.Time, limit int) ([]*models.Share, error) {
	db := r.conn(ctx).
		Model(&models.Share{}).
		Where("expire_at IS NOT NULL AND expire_at < ?", before)
	if limit > 0 {
		db = db.Limit(limit)
	}
	var shares []*models.Share
	if err := db.Find(&shares).Error; err != nil {
		return nil, fmt.Errorf("share_repo: FindExpired: %w", err)
	}
	return shares, nil
}
