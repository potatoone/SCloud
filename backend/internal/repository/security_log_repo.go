package repository

import (
	"context"
	"fmt"
	"strings"
	"time"

	"gorm.io/gorm"

	"scloud/internal/models"
)

// securityLogRepo SecurityLogRepository 实现。
type securityLogRepo struct {
	db     *gorm.DB
	driver string
}

// NewSecurityLogRepository 创建 SecurityLogRepository 实例。
func NewSecurityLogRepository(db *gorm.DB) SecurityLogRepository {
	return &securityLogRepo{db: db, driver: db.Dialector.Name()}
}

func (r *securityLogRepo) Create(ctx context.Context, log *models.SecurityLog) error {
	return txFrom(ctx, r.db).Create(log).Error
}

// maxSecurityLogPageSize 安全日志列表单页最大条数。
const maxSecurityLogPageSize = 200

// MaxSecurityLogCountScan 计数子查询最多扫描的行数(管理端 total 的上界)。
//
// 为什么必须有界:安全日志只按保留期(默认 90 天)回收,规模上可达千万行;
// 管理端每翻一页、每改一次筛选都会触发一次 COUNT(*) —— 无界计数意味着
// "翻一页 = 全表扫一遍",几个管理员同时看日志就把连接池和 IO 吃光
// (R8 性能 #5 的"管理端计数反噬")。
//
// 计数改成 SELECT COUNT(*) FROM (SELECT 1 ... WHERE ... LIMIT N) t:
// 单次请求成本恒定(与表大小无关),代价是 total 变成下界 —— 真实条数超过
// N 时报告 N。调用方按"N+"展示(见 security_log_handler.totalCapped)。
const MaxSecurityLogCountScan = 50000

// countScanLimit 计数扫描上限,仅测试覆盖用(生产恒为 MaxSecurityLogCountScan)。
var countScanLimit = MaxSecurityLogCountScan

func (r *securityLogRepo) List(ctx context.Context, page, pageSize int, filter SecurityLogFilter) ([]*models.SecurityLog, int64, error) {
	if page < 1 {
		page = 1
	}
	// pageSize 非法时用默认 50;超过上限时 clamp 到上限(而非重置为 50,
	// 避免调用方传入较大 pageSize 时被静默缩水导致分页混乱)。
	if pageSize < 1 {
		pageSize = 50
	} else if pageSize > maxSecurityLogPageSize {
		pageSize = maxSecurityLogPageSize
	}

	// 筛选条件收在闭包里,Count 与 Find 各调一次 —— 复用同一个 *gorm.DB
	// 会把链式状态带进 Count(GORM 的经典陷阱),而两处各写一遍 WHERE
	// 又迟早会漂移,导致"总数与列表不符"。
	applyFilter := func(db *gorm.DB) *gorm.DB {
		if filter.Action != "" {
			db = db.Where("action = ?", filter.Action)
		}
		if filter.Username != "" {
			// 转义通配符 + 显式 ESCAPE(不能省:SQLite 的 LIKE 没有默认转义字符,
			// 只转义不声明会让反斜杠变成字面量,搜 "a\b" 反而搜不到)。
			// 套 LOWER 的理由见 user_repo.FindAll:让大小写行为不随数据库而变,
			// 并与管理端用户搜索保持一致。
			db = db.Where("LOWER(username) LIKE ? ESCAPE '\\'",
				"%"+strings.ToLower(escapeLikeKeyword(filter.Username))+"%")
		}
		if filter.Status != "" {
			db = db.Where("status = ?", filter.Status)
		}
		if filter.From != nil {
			db = db.Where("created_at >= ?", *filter.From)
		}
		if filter.To != nil {
			// 右开区间,上界由调用方换算成"次日零点"。
			db = db.Where("created_at < ?", *filter.To)
		}
		return db
	}

	// 计数走"子查询 + LIMIT"而不是直接 COUNT(*):保留窗口内堆积到千万行时,
	// 无界 COUNT 会让每次翻页都扫全表(见 MaxSecurityLogCountScan 注释)。
	// 这里复用 applyFilter 生成子查询,保证 Count 与 Find 的 WHERE 完全一致。
	var total int64
	countSub := applyFilter(txFrom(ctx, r.db).Model(&models.SecurityLog{})).
		Select("1").Limit(countScanLimit)
	if err := txFrom(ctx, r.db).
		Raw("SELECT COUNT(*) FROM (?) AS t", countSub).
		Scan(&total).Error; err != nil {
		return nil, 0, err
	}

	var logs []*models.SecurityLog
	if err := applyFilter(txFrom(ctx, r.db).Model(&models.SecurityLog{})).
		Order("created_at DESC").
		Offset((page - 1) * pageSize).
		Limit(pageSize).
		Find(&logs).Error; err != nil {
		return nil, 0, err
	}

	return logs, total, nil
}

// WithTx 返回带事务的 SecurityLogRepository。
// 用于在事务上下文中写入安全日志。
func (r *securityLogRepo) WithTx(tx *gorm.DB) SecurityLogRepository {
	return &securityLogRepo{db: tx}
}

// CountActiveUsers 统计 since 以来有成功登录(status='success')的去重用户数。
// 单条 COUNT(DISTINCT user_id),不载入日志明细。
func (r *securityLogRepo) CountActiveUsers(ctx context.Context, since time.Time) (int64, error) {
	var count int64
	if err := txFrom(ctx, r.db).
		Model(&models.SecurityLog{}).
		Where("action = ? AND status = ? AND created_at >= ?", "login", "success", since).
		Distinct("user_id").
		Count(&count).Error; err != nil {
		return 0, fmt.Errorf("security_log_repo: CountActiveUsers: %w", err)
	}
	return count, nil
}

// AggregateActiveTrend 按天分组统计 since 以来每日成功登录的去重用户数。
//
// 供 stats 趋势图(type=active)使用。与 CountActiveUsers 同口径(action='login'
// 且 status='success'),只是把单个计数换成"按天"的 COUNT(DISTINCT user_id)。
// 只返回有数据的天,缺口由上层(stats)补零 —— 图表需要连续的时间轴。
func (r *securityLogRepo) AggregateActiveTrend(ctx context.Context, since time.Time) ([]ActiveTrendRow, error) {
	var rows []ActiveTrendRow
	if err := txFrom(ctx, r.db).
		Model(&models.SecurityLog{}).
		Select(dayGroupExpr(r.driver)+" AS day, COUNT(DISTINCT user_id) AS active_users").
		Where("action = ? AND status = ? AND created_at >= ?", "login", "success", since).
		Group(dayGroupExpr(r.driver)).
		Order("day").
		Scan(&rows).Error; err != nil {
		return nil, fmt.Errorf("security_log_repo: AggregateActiveTrend: %w", err)
	}
	return rows, nil
}

// _ 确保接口实现检查（编译期）。
var _ SecurityLogRepository = (*securityLogRepo)(nil)
