package handler

import (
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"

	"scloud/internal/http/response"
	"scloud/internal/service"
)

// SecurityLogHandler 安全日志管理 HTTP handler。
//
// 路由:
//   - GET /admin/security-logs  分页查询安全日志(支持按 action/username 筛选)
//
// 依赖 service.SecurityLogService 而非 repository:查询的必须使用即下界的
// 有界计数语义属于领域知识,留在 service 层(见 SecurityLogPage.TotalCapped),
// handler 只做参数解析、DTO 组装与响应收口。
type SecurityLogHandler struct {
	svc *service.SecurityLogService
}

// NewSecurityLogHandler 创建 SecurityLogHandler 实例。
func NewSecurityLogHandler(svc *service.SecurityLogService) *SecurityLogHandler {
	return &SecurityLogHandler{svc: svc}
}

// securityLogDTO 安全日志 DTO。
// ID / UserID 为 Snowflake(int64),JSON 数字超过 JS Number.MAX_SAFE_INTEGER 会丢精度,
// 因此统一转为字符串返回;CreatedAt 与全局响应保持一致,使用 RFC3339。
type securityLogDTO struct {
	ID        string `json:"id"`
	UserID    string `json:"userId"`
	Username  string `json:"username"`
	Action    string `json:"action"`
	Resource  string `json:"resource"`
	IP        string `json:"ip"`
	UA        string `json:"ua"`
	Status    string `json:"status"`
	Detail    string `json:"detail"`
	CreatedAt string `json:"createdAt"`
}

// ListLogs 分页查询安全日志。
// GET /admin/security-logs?page=&pageSize=&action=&username=&status=&from=&to=
//
// from / to 为时间区间,左闭右开:纯日期(2026-09-19)按 UTC 日解释,
// to 会自动换算成次日零点,因此"选到今天"包含今天全天的记录。
func (h *SecurityLogHandler) ListLogs(c *gin.Context) {
	page, _ := strconv.Atoi(c.DefaultQuery("page", "1"))
	pageSize, _ := strconv.Atoi(c.DefaultQuery("pageSize", "50"))

	// 非法筛选值一律 400。静默忽略会让管理员看到未筛选的全量日志,
	// 却以为筛选生效了 —— 日志页尤其危险,因为"查不到可疑记录"正是审计结论。
	status, err := parseLogStatusQuery(c.Query("status"))
	if err != nil {
		response.RespondParamError(c, err)
		return
	}
	from, err := parseTimeBound(c.Query("from"), false)
	if err != nil {
		response.RespondParamError(c, err)
		return
	}
	to, err := parseTimeBound(c.Query("to"), true)
	if err != nil {
		response.RespondParamError(c, err)
		return
	}

	filter := service.SecurityLogFilter{
		Action:   c.Query("action"),
		Username: c.Query("username"),
		Status:   status,
		From:     from,
		To:       to,
	}

	result, err := h.svc.List(c.Request.Context(), page, pageSize, filter)
	if err != nil {
		c.JSON(http.StatusInternalServerError,
			response.Fail(response.ErrCodeDatabaseError, "查询安全日志失败"))
		return
	}

	dtos := make([]securityLogDTO, 0, len(result.Logs))
	for _, l := range result.Logs {
		dtos = append(dtos, securityLogDTO{
			ID:        strconv.FormatInt(l.ID, 10),
			UserID:    strconv.FormatInt(l.UserID, 10),
			Username:  l.Username,
			Action:    l.Action,
			Resource:  l.Resource,
			IP:        l.IP,
			UA:        l.UA,
			Status:    l.Status,
			Detail:    l.Detail,
			CreatedAt: l.CreatedAt.Format(time.RFC3339),
		})
	}

	// service 层如实上报计数是否触顶(result.TotalCapped):审计场景下"共 5 万条"
	// 与"5 万条以上"是两种结论,后者不能断言"再没有可疑记录",前端按 "N+" 展示。
	c.JSON(http.StatusOK, response.OK(gin.H{
		"items":       dtos,
		"total":       result.Total,
		"totalCapped": result.TotalCapped,
		"page":        page,
		"pageSize":    pageSize,
	}))
}
