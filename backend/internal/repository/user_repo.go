// Package repository 的用户数据访问实现。
//
// 对应 sc_users 表,实现 UserRepository 接口(repository.go 中定义)。
// 使用 GORM 作为 ORM,ID 通过 Snowflake 生成(非自增)。
package repository

import (
	"context"
	"fmt"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"scloud/internal/models"
	"scloud/internal/pkg/id"
)

// userRepository UserRepository 接口的 GORM 实现。
type userRepository struct {
	db *gorm.DB
}

// NewUserRepository 创建 UserRepository 实例。
func NewUserRepository(db *gorm.DB) UserRepository {
	return &userRepository{db: db}
}

// conn 返回当前 context 关联的 *gorm.DB(事务或基础连接)。
// 与 node_repo / share_repo 一致的事务传播模式:service 层通过
// repository.WithTx(ctx, tx) 注入句柄后,本 repo 的方法自动参与同一事务。
func (r *userRepository) conn(ctx context.Context) *gorm.DB {
	return txFrom(ctx, r.db).WithContext(ctx)
}

// FindByID 按 ID 查询用户。
func (r *userRepository) FindByID(ctx context.Context, id int64) (*models.User, error) {
	var u models.User
	if err := r.conn(ctx).First(&u, id).Error; err != nil {
		return nil, err
	}
	return &u, nil
}

// FindByUsername 按用户名查询用户。
//
// 大小写不敏感:用 LOWER 比较,使 "alice" 与 "Alice" 解析到同一账号。
// 这是 P0-5(用户名大小写变体导致个人空间错位)的核心修复点之一 —— 登录、WebDAV
// 路径映射、分享/ACL 按名解析都依赖此查找,统一不敏感后无论用户输入何种大小写
// 都能定位到正确的(规范形态的)存储账号,避免映射到错误/不存在的个人空间。
// 若库中存在仅大小写不同的两个账号(历史脏数据),LOWER 后 First 取其一;新建账号
// 已统一小写,且建号前的重名检查同样走本方法,故不会新增大小写变体重名。
func (r *userRepository) FindByUsername(ctx context.Context, username string) (*models.User, error) {
	var u models.User
	if err := r.conn(ctx).Where("LOWER(username) = LOWER(?)", username).First(&u).Error; err != nil {
		return nil, err
	}
	return &u, nil
}

// FindByEmail 按邮箱查询用户。
func (r *userRepository) FindByEmail(ctx context.Context, email string) (*models.User, error) {
	var u models.User
	if err := r.conn(ctx).Where("email = ?", email).First(&u).Error; err != nil {
		return nil, err
	}
	return &u, nil
}

// FindAll 分页查询用户列表,返回用户列表和总数。
func (r *userRepository) FindAll(ctx context.Context, opts ListOptions) ([]*models.User, int64, error) {
	page := opts.Page
	if page < 1 {
		page = 1
	}
	pageSize := opts.PageSize
	if pageSize < 1 {
		pageSize = 50
	}
	if pageSize > 500 {
		pageSize = 500
	}
	offset := (page - 1) * pageSize

	// 排序字段映射
	sortCol := "created_at"
	switch opts.Sort {
	case "name":
		sortCol = "username"
	case "updated_at":
		sortCol = "updated_at"
	}
	order := "ASC"
	if opts.Order == "desc" {
		order = "DESC"
	}

	// 筛选条件收在一个闭包里,Count 与 Find 各调一次。
	//
	// 此前 Count 与 Find 各建一次查询、且两处都没有 WHERE —— 结果就是管理端
	// 用户列表的关键字筛选完全不存在(前端一直在发 q,后端从未读过)。
	// 写成闭包而不是复用同一个 *gorm.DB:后者会把 Order/Select 等链式状态带进
	// Count,是 GORM 的经典陷阱。
	applyFilter := func(db *gorm.DB) *gorm.DB {
		f := opts.UserFilter
		if f == nil {
			return db
		}
		if f.Keyword != "" {
			// 转义通配符 + ESCAPE,昵称/邮箱可空用 COALESCE —— 同 SearchByKeyword。
			// 整串条件自带括号:里面是 OR,若依赖 GORM 自动分组,一旦某次它没加括号,
			// 后面的 AND 条件就会被 OR 短路掉(本项目在搜索收窄上踩过同一个坑)。
			//
			// 两侧都套 LOWER:LIKE 的大小写敏感性由数据库排序规则决定 ——
			// PG 区分大小写、SQLite 对 ASCII 不区分。不统一的话"搜 Alice 能不能
			// 找到 alice"取决于部署用的是哪个库,而且测试(跑 SQLite)会掩盖
			// 生产(跑 PG)的差异。前导 % 本就用不上 btree 索引,套 LOWER 无额外代价。
			pattern := "%" + strings.ToLower(escapeLikeKeyword(f.Keyword)) + "%"
			db = db.Where(
				"(LOWER(username) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(nickname, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(email, '')) LIKE ? ESCAPE '\\')",
				pattern, pattern, pattern)
		}
		if f.Status != nil {
			db = db.Where("status = ?", *f.Status)
		}
		if f.Role != "" {
			db = db.Where("role = ?", f.Role)
		}
		if f.CreatedFrom != nil {
			db = db.Where("created_at >= ?", *f.CreatedFrom)
		}
		if f.CreatedTo != nil {
			// 右开区间:调用方把用户选的结束日期换算成"次日零点",
			// 这样已有时分秒的记录不会被漏掉。
			db = db.Where("created_at < ?", *f.CreatedTo)
		}
		// 冻结筛选:默认(0)仅活跃、隐藏已冻结;1=含冻结;2=仅冻结。
		switch f.Frozen {
		case 2:
			db = db.Where("frozen_at IS NOT NULL")
		case 1:
			// 不附加条件,活跃与冻结都返回
		default:
			db = db.Where("frozen_at IS NULL")
		}
		return db
	}

	var total int64
	if err := applyFilter(r.conn(ctx).Model(&models.User{})).Count(&total).Error; err != nil {
		return nil, 0, err
	}

	var users []*models.User
	if err := applyFilter(r.conn(ctx).Model(&models.User{})).
		Order(sortCol + " " + order).
		Offset(offset).
		Limit(pageSize).
		Find(&users).Error; err != nil {
		return nil, 0, err
	}

	return users, total, nil
}

// SearchByKeyword 按用户名/昵称关键字检索用户。
//
// 供 ACL 授权目标选择器使用(目录 owner 或管理员挑选被授权人)。
// 只 Select 公开标识列,不返回邮箱/配额等敏感字段;调用方负责鉴权与 limit 上限。
func (r *userRepository) SearchByKeyword(ctx context.Context, keyword string, limit int) ([]*models.User, error) {
	if limit <= 0 {
		limit = 20
	}
	if limit > 50 {
		limit = 50
	}
	// 两侧套 LOWER,与 FindAll 一致:LIKE 大小写敏感性随数据库排序规则而异
	// (PG 区分、SQLite 对 ASCII 不区分),不统一会让"搜 alice 能否找到 Alice"
	// 取决于部署的库。前导 % 用不上 btree 索引,套 LOWER 无额外代价。
	pattern := "%" + strings.ToLower(escapeLikeKeyword(keyword)) + "%"

	var users []*models.User
	// nickname 可为 NULL,串联比较时用 COALESCE 兜底。
	if err := r.conn(ctx).
		Select("id, username, nickname, status").
		Where("LOWER(username) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(nickname, '')) LIKE ? ESCAPE '\\'", pattern, pattern).
		Order("username ASC").
		Limit(limit).
		Find(&users).Error; err != nil {
		return nil, fmt.Errorf("user_repo: SearchByKeyword: %w", err)
	}
	return users, nil
}

// escapeLikeKeyword 转义 LIKE 通配符,避免关键字中的 %/_ 被当作模式匹配。
func escapeLikeKeyword(s string) string {
	var b strings.Builder
	for _, c := range s {
		switch c {
		case '\\', '%', '_':
			b.WriteByte('\\')
		}
		b.WriteRune(c)
	}
	return b.String()
}

// Count 统计用户总数。
func (r *userRepository) Count(ctx context.Context) (int64, error) {
	var count int64
	if err := r.conn(ctx).Model(&models.User{}).Count(&count).Error; err != nil {
		return 0, err
	}
	return count, nil
}

// Create 创建用户。若 ID 未设置则自动生成 Snowflake ID。
func (r *userRepository) Create(ctx context.Context, u *models.User) error {
	if u.ID == 0 {
		newID, err := id.Next()
		if err != nil {
			return err
		}
		u.ID = newID
	}
	return r.conn(ctx).Create(u).Error
}

// Update 按调用方实际可变的字段做定向更新(而非 Save 全字段),降低并发丢更新风险。
//
// 当前调用方(auth_service 登录/重置密码/个人资料、org_sync)只修改
// password / last_login / email / nickname / avatar。Save 会把整行写回,可能覆盖
// 并发发生的 role/status/quota/used_bytes 变更;此处用 Select 限定列。
// 注意:Select + Updates 会包含零值字段(如 nil 指针写 NULL),与 Save 对这些
// 字段的语义一致。若新增调用方修改其它字段,需同步扩展列清单
// (个人资料更新曾因 avatar 不在列清单内被静默丢弃,已补齐)。
func (r *userRepository) Update(ctx context.Context, u *models.User) error {
	return r.conn(ctx).Model(u).
		Select("password", "last_login", "email", "nickname", "avatar").
		Updates(u).Error
}

// UpdateAdminFields 在单条 UPDATE 中原子更新管理字段(status/quota_bytes/role),
// 仅更新非 nil 的字段(nil 表示不修改)。避免多次独立 UPDATE 的非原子中间态。
func (r *userRepository) UpdateAdminFields(ctx context.Context, id int64, status *int16, quotaBytes *int64, role *string) error {
	fields := make(map[string]any, 3)
	if status != nil {
		fields["status"] = *status
	}
	if quotaBytes != nil {
		fields["quota_bytes"] = *quotaBytes
	}
	if role != nil {
		fields["role"] = *role
	}
	if len(fields) == 0 {
		return nil
	}
	return r.conn(ctx).Model(&models.User{}).Where("id = ?", id).Updates(fields).Error
}

// UpdateStatus 更新用户状态(1=正常, 0=禁用)。
func (r *userRepository) UpdateStatus(ctx context.Context, id int64, status int16) error {
	return r.conn(ctx).Model(&models.User{}).
		Where("id = ?", id).
		Update("status", status).Error
}

// UpdateQuota 更新用户配额。
func (r *userRepository) UpdateQuota(ctx context.Context, id int64, quotaBytes int64) error {
	return r.conn(ctx).Model(&models.User{}).
		Where("id = ?", id).
		Update("quota_bytes", quotaBytes).Error
}

// UpdateRole 更新用户角色。
func (r *userRepository) UpdateRole(ctx context.Context, id int64, role string) error {
	return r.conn(ctx).Model(&models.User{}).
		Where("id = ?", id).
		Update("role", role).Error
}

// SoftDeleteUser 软删除(冻结)用户:置 frozen_at 时间戳。
// 仅更新该列,个人空间节点与分享记录原样保留,可经 RestoreUser 恢复。
func (r *userRepository) SoftDeleteUser(ctx context.Context, id int64, at time.Time) error {
	return r.conn(ctx).Model(&models.User{}).
		Where("id = ?", id).
		Update("frozen_at", at).Error
}

// RestoreUser 恢复(解冻)用户:清空 frozen_at,立即可重新登录。
func (r *userRepository) RestoreUser(ctx context.Context, id int64) error {
	return r.conn(ctx).Model(&models.User{}).
		Where("id = ?", id).
		Update("frozen_at", nil).Error
}

// usedBytesDeltaExpr 生成"used_bytes += delta 并钳制到 0 下界"的 SQL 表达式。
//
// 下界钳制:used_bytes 不允许被减成负数。退款路径(回收站 Purge、上传失败回滚、
// 解压返还、病毒隔离)在重试与并发叠加时可能重复返还,裸 "used_bytes + delta" 会把
// 用量打成负数,而 TryIncreaseUsedBytes 的准入条件是
// "used_bytes + delta <= quota_bytes" —— 一旦为负,该条件恒真,配额被彻底击穿。
//
// 用 CASE WHEN 而非 GREATEST():后者不是 SQLite 的函数(SQLite 只有标量 MAX),
// 而本项目 PostgreSQL 与 SQLite 双栈,写 GREATEST 会让 SQLite 部署在这一行直接报错。
func usedBytesDeltaExpr(delta int64) clause.Expr {
	return gorm.Expr("CASE WHEN used_bytes + ? < 0 THEN 0 ELSE used_bytes + ? END", delta, delta)
}

// IncrementUsedBytes 原子增减用户已用空间(delta 为负表示减少)。
func (r *userRepository) IncrementUsedBytes(ctx context.Context, id int64, delta int64) error {
	return r.conn(ctx).Model(&models.User{}).
		Where("id = ?", id).
		UpdateColumn("used_bytes", usedBytesDeltaExpr(delta)).Error
}

// TryIncreaseUsedBytes 原子条件增加用户已用空间,消除配额校验的 TOCTOU 竞态。
// 仅当 quotaBytes <= 0(不限额)或 used_bytes + delta <= quota_bytes 时生效,
// 通过单条条件 UPDATE 完成"校验 + 扣减",调用方以返回值(基于 RowsAffected)
// 判断配额是否充足,而非先读后判。
func (r *userRepository) TryIncreaseUsedBytes(ctx context.Context, id int64, delta int64, quotaBytes int64) (bool, error) {
	res := r.conn(ctx).Model(&models.User{}).
		Where("id = ? AND (quota_bytes <= 0 OR used_bytes + ? <= quota_bytes)", id, delta).
		UpdateColumn("used_bytes", gorm.Expr("used_bytes + ?", delta))
	if res.Error != nil {
		return false, res.Error
	}
	return res.RowsAffected > 0, nil
}
