// Package handler 的 ACL(访问控制列表)模块 HTTP handler。
//
// acl_handler.go 对应路由(均需登录,管理权限在 service 层按 owner-or-admin 判定):
//   - GET    /files/acl?path=                     列出节点上的 ACL 条目
//   - PUT    /files/acl/user  {path,userId,perm}  设置/更新用户级 ACL
//   - DELETE /files/acl/user?path=&userId=        删除用户级 ACL
//   - PUT    /files/acl/group {path,groupId,perm} 设置/更新组级 ACL
//   - DELETE /files/acl/group?path=&groupId=      删除组级 ACL
//   - GET    /files/granted                       我被授予的节点("共享给我")
//   - GET    /principals?q=&type=&limit=          授权目标候选(用户/组)
//
// 四个变更端点成功后会写安全日志(acl_grant / acl_revoke,尽力而为不影响主流程)。
//
// 本模块是 sc_acl_users / sc_acl_groups 的唯一外部写入口。没有它时,
// 除了"注册时给自己家目录授权"这一处内置调用外没有任何途径把目录授予他人,
// 非 owner 的有效权限恒为 0 —— 共享空间与用户组无法真正使用。
//
// 为什么放在 authed 组而不是 admin 组:目录 owner 授权自己的文件是常规用法,
// 不应要求管理员介入;是否允许由 PermissionService.manageableNode 判定。
package handler

import (
	"fmt"
	"net/http"
	"strconv"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"

	"scloud/internal/http/middleware"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/logger"
	"scloud/internal/service"
)

// principalSearchLimit 授权目标检索的返回条数上限。
const principalSearchLimit = 50

// ACLHandler 处理 ACL 管理请求。
type ACLHandler struct {
	svc *service.PermissionService
	// audit 可选:注入后把授权/撤销写入安全日志(acl_grant / acl_revoke)。
	// 类型是消费方定义的 auditSink 接口而非具体仓储:handler 只需要"能写一条日志",
	// 依赖数据层实现会违反 handler → service → repository 的分层(见 audit_sink.go)。
	audit auditSink
}

// NewACLHandler 创建 ACLHandler 实例。
// audit 可为 nil(不审计);生产装配传入 repository.NewSecurityLogRepository(db)。
func NewACLHandler(svc *service.PermissionService, audit auditSink) *ACLHandler {
	return &ACLHandler{svc: svc, audit: audit}
}

// RegisterRoutes 在指定路由组上注册 ACL 端点。
// 调用方负责确保该组已挂载 RequireAuth。
func (h *ACLHandler) RegisterRoutes(rg *gin.RouterGroup) {
	rg.GET("/files/acl", h.ListACLs)
	rg.PUT("/files/acl/user", h.SetUserACL)
	rg.DELETE("/files/acl/user", h.DeleteUserACL)
	rg.PUT("/files/acl/group", h.SetGroupACL)
	rg.DELETE("/files/acl/group", h.DeleteGroupACL)
	rg.GET("/principals", h.ListPrincipals)
	// "共享给我":列出被显式授予我 ACL 且当前可读的节点。
	rg.GET("/files/granted", h.ListGranted)
}

// ============================================================================
// 请求体定义
// ============================================================================

// setUserACLReq 设置用户级 ACL 的请求体。
//
// UserID 取字符串而非 int64:主键是 Snowflake,当前量级约 9e16,已超出 JS Number
// 安全整数上限 2^53≈9e15。前端从列表接口拿到的 ID 本身就是字符串(后端 DTO 统一
// 用 strconv.FormatInt 下发),若此处声明为 int64,请求体会因
// "cannot unmarshal string into int64" 直接 400。声明为字符串再解析是两端一致的写法。
type setUserACLReq struct {
	Path   string `json:"path" binding:"required"`
	UserID string `json:"userId" binding:"required"`
	Perm   int    `json:"perm"`
}

// setGroupACLReq 设置组级 ACL 的请求体(GroupID 为字符串,理由同 setUserACLReq)。
type setGroupACLReq struct {
	Path    string `json:"path" binding:"required"`
	GroupID string `json:"groupId" binding:"required"`
	Perm    int    `json:"perm"`
}

// ============================================================================
// 端点实现
// ============================================================================

// ListACLs 列出指定路径节点的 ACL 条目。
// GET /files/acl?path=
func (h *ACLHandler) ListACLs(c *gin.Context) {
	p := c.Query("path")
	if p == "" {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "path 缺失"))
		return
	}

	res, err := h.svc.ListACLsOnPath(c.Request.Context(), currentUser(c), p)
	if err != nil {
		handleFileError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(res))
}

// SetUserACL 设置/更新用户级 ACL。
// PUT /files/acl/user
func (h *ACLHandler) SetUserACL(c *gin.Context) {
	var req setUserACLReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}
	targetUserID, perr := strconv.ParseInt(req.UserID, 10, 64)
	if perr != nil || targetUserID <= 0 {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "userId 无效"))
		return
	}
	if err := h.svc.SetUserACLOnPath(c.Request.Context(), currentUser(c), req.Path, targetUserID, req.Perm); err != nil {
		handleFileError(c, err)
		return
	}
	h.auditACL(c, auditActionACLGrant, req.Path, fmt.Sprintf("user=%s perm=%d", req.UserID, req.Perm))
	c.JSON(http.StatusOK, response.OK(gin.H{"path": req.Path, "userId": req.UserID, "perm": req.Perm}))
}

// DeleteUserACL 删除用户级 ACL。
// DELETE /files/acl/user?path=&userId=
func (h *ACLHandler) DeleteUserACL(c *gin.Context) {
	p := c.Query("path")
	userID, err := strconv.ParseInt(c.Query("userId"), 10, 64)
	if p == "" || err != nil || userID <= 0 {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "path 与 userId 缺失或无效"))
		return
	}
	if err := h.svc.DeleteUserACLOnPath(c.Request.Context(), currentUser(c), p, userID); err != nil {
		handleFileError(c, err)
		return
	}
	h.auditACL(c, auditActionACLRevoke, p, fmt.Sprintf("user=%d", userID))
	c.JSON(http.StatusOK, response.OK(gin.H{"deleted": true}))
}

// SetGroupACL 设置/更新组级 ACL。
// PUT /files/acl/group
func (h *ACLHandler) SetGroupACL(c *gin.Context) {
	var req setGroupACLReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}
	targetGroupID, perr := strconv.ParseInt(req.GroupID, 10, 64)
	if perr != nil || targetGroupID <= 0 {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "groupId 无效"))
		return
	}
	if err := h.svc.SetGroupACLOnPath(c.Request.Context(), currentUser(c), req.Path, targetGroupID, req.Perm); err != nil {
		handleFileError(c, err)
		return
	}
	h.auditACL(c, auditActionACLGrant, req.Path, fmt.Sprintf("group=%s perm=%d", req.GroupID, req.Perm))
	c.JSON(http.StatusOK, response.OK(gin.H{"path": req.Path, "groupId": req.GroupID, "perm": req.Perm}))
}

// DeleteGroupACL 删除组级 ACL。
// DELETE /files/acl/group?path=&groupId=
func (h *ACLHandler) DeleteGroupACL(c *gin.Context) {
	p := c.Query("path")
	groupID, err := strconv.ParseInt(c.Query("groupId"), 10, 64)
	if p == "" || err != nil || groupID <= 0 {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "path 与 groupId 缺失或无效"))
		return
	}
	if err := h.svc.DeleteGroupACLOnPath(c.Request.Context(), currentUser(c), p, groupID); err != nil {
		handleFileError(c, err)
		return
	}
	h.auditACL(c, auditActionACLRevoke, p, fmt.Sprintf("group=%d", groupID))
	c.JSON(http.StatusOK, response.OK(gin.H{"deleted": true}))
}

// ListPrincipals 检索可作为授权目标的主体(用户 / 组)。
//
// GET /principals?q=&type=user|group=&limit=
//
// 仅返回 id / name / nickname 最小标识集合,不含邮箱等字段。需要登录,
// 但不对调用者做管理员限制——目录 owner 授权自己的文件时也需要候选列表。
//
// 组(type=group)按成员身份收敛:admin 看全量,普通用户只看自己所属的组,
// 不再把组织架构对任意登录用户全量广播(详见 PermissionService.ListGroupsForUser)。
func (h *ACLHandler) ListPrincipals(c *gin.Context) {
	q := c.Query("q")
	typ := c.Query("type")
	limit, err := strconv.Atoi(c.Query("limit"))
	if err != nil || limit <= 0 {
		limit = 20
	}
	if limit > principalSearchLimit {
		limit = principalSearchLimit
	}

	ctx := c.Request.Context()

	switch typ {
	case "user":
		users, uerr := h.svc.SearchUsers(ctx, q, limit)
		if uerr != nil {
			handleFileError(c, uerr)
			return
		}
		c.JSON(http.StatusOK, response.OK(gin.H{"users": users}))
	case "group":
		// 收敛为"我所属的组"(admin 仍为全量),不再无条件返回全部组名
		groups, gerr := h.svc.ListGroupsForUser(ctx, currentUser(c))
		if gerr != nil {
			handleFileError(c, gerr)
			return
		}
		c.JSON(http.StatusOK, response.OK(gin.H{"groups": groups}))
	default:
		c.JSON(http.StatusBadRequest,
			response.Fail(response.ErrCodeParamInvalid, "type 必须为 user 或 group"))
	}
}

// ListGranted 列出"被授予给我"的节点(共享给我)。
// GET /files/granted
//
// 与 /files/acl 互补:后者是"我授予出去"(管理视角,按路径查),
// 本端点是"别人授予我"(使用视角,按当前用户反查)。
func (h *ACLHandler) ListGranted(c *gin.Context) {
	res, err := h.svc.ListGrantedRoots(c.Request.Context(), currentUser(c))
	if err != nil {
		handleFileError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(res))
}

// ============================================================================
// 审计
// ============================================================================

// 审计动作名(供管理后台安全日志按 action 筛选).
const (
	auditActionACLGrant  = "acl_grant"
	auditActionACLRevoke = "acl_revoke"
)

// maxAuditResourceLen sc_security_logs.resource 列宽(size:256)。
const maxAuditResourceLen = 256

// auditACL 记录 ACL 变更审计。
//
// 尽力而为:未注入仓储或写入失败都只告警,绝不因审计失败回滚已生效的授权变更
// (与 AuthService.recordLog 的策略一致)。
func (h *ACLHandler) auditACL(c *gin.Context, action, resource, detail string) {
	if h.audit == nil {
		return
	}
	// 按 rune 截断,避免把多字节字符切成非法 UTF-8(PostgreSQL 会拒绝)。
	if utf8.RuneCountInString(resource) > maxAuditResourceLen {
		resource = string([]rune(resource)[:maxAuditResourceLen])
	}
	actorID := middleware.GetUserID(c)
	entry := &models.SecurityLog{
		UserID:   actorID,
		Username: h.svc.UsernameOf(c.Request.Context(), actorID),
		Action:   action,
		Resource: resource,
		IP:       c.ClientIP(),
		UA:       c.Request.UserAgent(),
		Status:   "success",
		Detail:   detail,
	}
	if err := h.audit.Create(c.Request.Context(), entry); err != nil {
		logger.Warn("acl: audit log write failed",
			zap.String("action", action),
			zap.String("resource", resource),
			zap.Error(err))
	}
}
