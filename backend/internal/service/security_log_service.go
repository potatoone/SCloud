package service

import (
	"context"
	"time"

	"scloud/internal/models"
	"scloud/internal/repository"
)

// ============================================================================
// SecurityLogService 安全日志查询。
//
// 为什么需要这一层(K29):此前 security_log_handler 直接持有
// repository.SecurityLogRepository,导致"计数是有界的、触顶时 total 是下界"
// 这条**领域知识**被迫写进 handler —— handler 还得为此 import repository,
// 只为拿一个常量 MaxSecurityLogCountScan。handler 层因此反向依赖了数据层,
// 违反 handler → service → repository 的分层约定。
//
// 收敛到这里之后:handler 只表达"要哪些筛选条件",是否分页 clamp、LIKE 怎么
// 转义交给 repository(SQL 职责),"有界计数"怎么解释交给 service,三者各司其职。
// ============================================================================

// SecurityLogFilter 安全日志查询筛选条件。零值 / 空串表示不筛选。
//
// 为什么重定义一份而不是直接复用 repository.SecurityLogFilter:依赖方向不允许
// handler 反向依赖 repository,而 service 是唯一同时知道两侧的层,转换放这里最合适。
type SecurityLogFilter struct {
	// Action 动作,精确匹配(login/logout/register/oauth/admin/file_op/...)。空串 = 不限。
	Action string
	// Username 用户名,模糊匹配(大小写不敏感)。空串 = 不限。
	Username string
	// Status 结果,精确匹配(success/failed)。空串 = 不限。
	Status string
	// From / To 时间区间,左闭右开;nil = 不限。
	From *time.Time
	To   *time.Time
}

// SecurityLogPage 安全日志查询结果。
type SecurityLogPage struct {
	// Logs 当前页明细。永不为 nil,便于上层直接 JSON 序列化成 [] 而非 null。
	Logs []*models.SecurityLog
	// Total 条目总数。TotalCapped 为 true 时它是**下界**而非精确值。
	Total int64
	// TotalCapped 计数已触达 repository.MaxSecurityLogCountScan 的上界。
	//
	// 审计场景下"共 5 万条"与"5 万条以上"是两种结论:前者可以据此断言"再没有
	// 可疑记录",后者不行。这个信号必须由服务层如实上报,由前端按 "N+" 展示,
	// 含糊过去等于伪造结论。
	TotalCapped bool
}

// SecurityLogService 安全日志查询服务。
type SecurityLogService struct {
	repo repository.SecurityLogRepository
}

// NewSecurityLogService 创建 SecurityLogService 实例。
func NewSecurityLogService(repo repository.SecurityLogRepository) *SecurityLogService {
	return &SecurityLogService{repo: repo}
}

// List 分页查询安全日志。
//
// 参数与错误处理约定:
//   - page / pageSize 的 clamp 在 repository 内完成(分页语义属于 SQL 层);
//   - 仓储查询失败原样上抛,由 handler 统一转成 ApiError,不在本层吞掉;
//   - repo 为 nil(未装配)时返回空页而非 panic:安全日志是可选的旁路能力,
//     它挂掉不该让管理端整个不可用。
func (s *SecurityLogService) List(ctx context.Context, page, pageSize int, f SecurityLogFilter) (*SecurityLogPage, error) {
	if s.repo == nil {
		return &SecurityLogPage{Logs: []*models.SecurityLog{}}, nil
	}

	logs, total, err := s.repo.List(ctx, page, pageSize, repository.SecurityLogFilter{
		Action:   f.Action,
		Username: f.Username,
		Status:   f.Status,
		From:     f.From,
		To:       f.To,
	})
	if err != nil {
		return nil, err
	}
	if logs == nil {
		logs = []*models.SecurityLog{}
	}

	return &SecurityLogPage{
		Logs:        logs,
		Total:       total,
		TotalCapped: total >= repository.MaxSecurityLogCountScan,
	}, nil
}
