// Package handler 的分享模块 HTTP handler。
//
// share_handler.go 对应路由:
//
// 管理接口(需登录):
//   - POST   /shares         创建分享
//   - GET    /shares         我的分享列表
//   - PATCH  /shares/:id     更新(密码/有效期/限额)
//   - DELETE /shares/:id     取消分享
//
// 公开访问(无需登录):
//   - GET    /s/:token          校验 token,返回元信息 + 是否需密码
//   - POST   /s/:token/verify   提交密码
//   - GET    /s/:token/list     浏览分享目录
//   - GET    /s/:token/download 下载(单文件或目录 zip)
package handler

import (
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"

	"scloud/internal/http/middleware"
	"scloud/internal/http/request"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/apipath"
	"scloud/internal/pkg/logger"
	"scloud/internal/repository"
	"scloud/internal/service"
)

// shareCookieName 分享密码验证后的 cookie 名称前缀。
// 完整 cookie 名为 shareCookiePrefix + token,实现每个分享独立验证。
const shareCookiePrefix = "scloud_sp_"

// shareCookieMaxAge 分享验证 cookie 的有效期(秒),与 service.shareSessionTTL 一致。
const shareCookieMaxAge = 1800

// shareCookiePath 分享验证 cookie 的 Path。
//
// 必须等于公开分享端点的真实挂载目录(api 前缀 + /s/),否则浏览器按 Path
// 前缀匹配不会在 /api/v1/s/:token/list 等请求上回传该 cookie,表现为
// "密码验证成功但列目录/下载仍提示需要密码"。
const shareCookiePath = apipath.Prefix + "/s/"

// ShareHandler 分享模块 HTTP handler。
type ShareHandler struct {
	svc   *service.ShareService
	dlSvc *service.DownloadService
	// audit 可选:注入后把管理端的全站分享查询写入安全日志。
	// 查看"谁把什么文件分享出去了"属于敏感操作,必须留下访问痕迹。
	// 类型是消费方定义的 auditSink 接口而非具体仓储(见 audit_sink.go,K29)。
	audit auditSink
}

// NewShareHandler 创建 ShareHandler 实例。
//
// 参数:
//   - svc: 分享服务
//   - dlSvc: 下载服务(分享下载时复用)
//   - audit: 审计写入口,可为 nil(不审计)
func NewShareHandler(svc *service.ShareService, dlSvc *service.DownloadService, audit auditSink) *ShareHandler {
	return &ShareHandler{svc: svc, dlSvc: dlSvc, audit: audit}
}

// ============================================================================
// 管理接口(需登录)
// ============================================================================

// CreateShare 创建分享。POST /shares
func (h *ShareHandler) CreateShare(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req request.ShareCreateReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	var maxDownloads *int32
	if req.MaxDownloads != nil {
		v := int32(*req.MaxDownloads)
		maxDownloads = &v
	}

	result, err := h.svc.Create(c.Request.Context(), user, service.ShareCreateReq{
		Path:         req.Path,
		Remark:       req.Remark,
		Password:     req.Password,
		ExpireAt:     req.ExpireAt,
		MaxDownloads: maxDownloads,
	})
	if err != nil {
		handleShareError(c, err)
		return
	}

	// 创建分享 = 文件对外暴露的起点,记入安全日志(resource 为被分享的路径)。
	// 不记 token 原文:它是访问凭证。
	h.auditShare(c, auditActionShareCreate, req.Path,
		fmt.Sprintf("shareId=%d remark=%s", result.ID, req.Remark))

	c.JSON(http.StatusOK, response.OK(response.ShareCreateResultDTO{
		ID:          strconv.FormatInt(result.ID, 10),
		Token:       result.Token,
		URL:         result.URL,
		HasPassword: result.HasPassword,
	}))
}

// shareListReq 分享列表查询参数（不需要 path）。
//
// 筛选维度:关键词(备注/路径)、状态、是否有密码、创建时间范围。
// 时间参数与安全日志页保持同一约定(见 parseTimeBound):纯日期按 UTC 日解释,
// to 自动换算为次日零点,因此"选到今天"包含今天全天。
type shareListReq struct {
	Page        int    `form:"page,default=1" binding:"min=1"`
	PageSize    int    `form:"pageSize,default=50" binding:"min=1,max=500"`
	Keyword     string `form:"keyword"`
	Status      string `form:"status"`
	HasPassword *bool  `form:"hasPassword"`
	From        string `form:"from"`
	To          string `form:"to"`
}

// shareItemDTO 分享列表项响应。用户侧与管理端共用:
// 管理端额外填充 ownerId / ownerName,用户侧这两个字段恒为本人。
type shareItemDTO struct {
	ID           string `json:"id"`
	Token        string `json:"token"`
	NodeName     string `json:"nodeName"`
	NodePath     string `json:"nodePath"`
	Remark       string `json:"remark"`
	HasPassword  bool   `json:"hasPassword"`
	Downloads    int32  `json:"downloads"`
	MaxDownloads *int32 `json:"maxDownloads,omitempty"`
	ExpireAt     string `json:"expireAt,omitempty"`
	CreatedAt    string `json:"createdAt"`
	IsDir        bool   `json:"isDir"`
	OwnerID      string `json:"ownerId"`
	OwnerName    string `json:"ownerName,omitempty"`
}

// toShareItemDTOs 把 service 层列表项转换为响应 DTO。
func toShareItemDTOs(items []*service.ShareListItem) []shareItemDTO {
	dtos := make([]shareItemDTO, 0, len(items))
	for _, item := range items {
		dto := shareItemDTO{
			ID:           strconv.FormatInt(item.Share.ID, 10),
			Token:        item.Share.Token,
			NodeName:     item.NodeName,
			NodePath:     item.NodePath,
			Remark:       item.Share.Remark,
			HasPassword:  item.Share.Password != nil && *item.Share.Password != "",
			Downloads:    item.Share.Downloads,
			MaxDownloads: item.Share.MaxDownloads,
			CreatedAt:    item.Share.CreatedAt.Format(time.RFC3339),
			OwnerID:      strconv.FormatInt(item.Share.OwnerID, 10),
			OwnerName:    item.OwnerName,
		}
		if item.Share.ExpireAt != nil {
			dto.ExpireAt = item.Share.ExpireAt.Format(time.RFC3339)
		}
		if item.Share.IsDir != nil {
			dto.IsDir = *item.Share.IsDir
		}
		dtos = append(dtos, dto)
	}
	return dtos
}

// toShareFilter 把查询参数转换为仓储筛选条件。
//
// 非法筛选值一律返回错误而非静默忽略:静默忽略会让调用者以为筛选生效,
// 实际拿到未筛选的全量列表 —— 在"排查还有哪些链接在生效"的场景下,
// 这等于给出一个错误的审计结论。
func toShareFilter(req shareListReq) (repository.ShareListFilter, error) {
	status := strings.TrimSpace(req.Status)
	if !repository.ValidShareStatus(status) {
		return repository.ShareListFilter{}, fmt.Errorf("status 取值无效,仅支持 active / expired / exhausted")
	}

	from, err := parseTimeBound(req.From, false)
	if err != nil {
		return repository.ShareListFilter{}, err
	}
	to, err := parseTimeBound(req.To, true)
	if err != nil {
		return repository.ShareListFilter{}, err
	}
	if from != nil && to != nil && !from.Before(*to) {
		return repository.ShareListFilter{}, fmt.Errorf("开始时间必须早于结束时间")
	}

	return repository.ShareListFilter{
		Keyword:     strings.TrimSpace(req.Keyword),
		Status:      status,
		HasPassword: req.HasPassword,
		CreatedFrom: from,
		CreatedTo:   to,
		Page:        req.Page,
		PageSize:    req.PageSize,
	}, nil
}

// ListShares 我的分享列表。GET /shares?page=&pageSize=&keyword=&status=&hasPassword=&from=&to=
func (h *ShareHandler) ListShares(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req shareListReq
	if err := c.ShouldBindQuery(&req); err != nil {
		response.RespondParamError(c, err)
		return
	}

	filter, err := toShareFilter(req)
	if err != nil {
		response.RespondParamError(c, err)
		return
	}

	items, total, err := h.svc.ListMine(c.Request.Context(), user, filter)
	if err != nil {
		handleShareError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(gin.H{
		"items": toShareItemDTOs(items),
		"total": total,
	}))
}

// ============================================================================
// 审计
// ============================================================================

// 分享相关的审计动作名(供安全日志按 action 筛选)。
//
// 只记录"改变了系统状态"的关键操作:创建 / 修改 / 撤销 / 管理员撤销。
// 刻意**不记录列表查询** —— 管理员查看全站分享是高频只读行为,逐次落库会把安全
// 日志淹没在噪声里,反而让真正需要被发现的授权变难检索(与 ACL 只记 acl_grant /
// acl_revoke 同一取舍)。
const (
	// auditActionShareCreate 创建分享:文件对外暴露的起点。
	auditActionShareCreate = "share_create"
	// auditActionShareUpdate 修改分享(密码/有效期/限额/备注)。
	auditActionShareUpdate = "share_update"
	// auditActionShareRevoke 分享者本人取消分享。
	auditActionShareRevoke = "share_revoke"
	// auditActionShareAdminRevoke 管理员取消他人分享:权限扩张动作,单独区分,
	// 便于在安全日志里筛出"管理员动过谁的链接"。
	auditActionShareAdminRevoke = "share_admin_revoke"
)

// AdminListShares 全站分享列表(管理员)。
// GET /admin/shares?ownerId=&owner=&keyword=&status=&hasPassword=&from=&to=
//
// 查看"谁把什么文件分享出去了"是高度敏感的操作,因此路由挂在 admin 组
// (RequireAuth + RequireAdmin)。查询本身是只读且高频,不写安全日志;
// 管理员的**删除**操作会写(见 AdminDeleteShare)。
//
// 属主筛选支持 ownerId(用户 ID,优先)与 owner(用户名):后者由服务端解析,
// 前端不必额外引入用户选择器。用户名不存在时返回空列表而非报错 ——
// 报错会让这个管理接口变成一个"可逐个探测用户名是否存在"的枚举器。
func (h *ShareHandler) AdminListShares(c *gin.Context) {
	var req shareListReq
	if err := c.ShouldBindQuery(&req); err != nil {
		response.RespondParamError(c, err)
		return
	}

	filter, err := toShareFilter(req)
	if err != nil {
		response.RespondParamError(c, err)
		return
	}

	if raw := strings.TrimSpace(c.Query("ownerId")); raw != "" {
		ownerID, perr := strconv.ParseInt(raw, 10, 64)
		if perr != nil || ownerID < 0 {
			c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "ownerId 无效"))
			return
		}
		filter.OwnerID = ownerID
	} else if name := strings.TrimSpace(c.Query("owner")); name != "" {
		ownerID, found, rerr := h.svc.ResolveOwnerID(c.Request.Context(), name)
		if rerr != nil {
			c.JSON(http.StatusInternalServerError,
				response.Fail(response.ErrCodeDatabaseError, "解析分享人失败"))
			return
		}
		if !found {
			c.JSON(http.StatusOK, response.OK(gin.H{"items": []shareItemDTO{}, "total": 0}))
			return
		}
		filter.OwnerID = ownerID
	}

	items, total, err := h.svc.ListAll(c.Request.Context(), filter)
	if err != nil {
		handleShareError(c, err)
		return
	}

	c.JSON(http.StatusOK, response.OK(gin.H{
		"items": toShareItemDTOs(items),
		"total": total,
	}))
}

// AdminDeleteShare 管理员取消任意分享。DELETE /admin/shares/:id
//
// 为什么管理员必须能删:分享链接独立于 ACL 权限体系 —— 用户改权限、退出组、
// 甚至调岗,已发出的链接都不会失效。若管理员只能"看"不能"撤",发现敏感文件被
// 对外分享时就毫无处置手段,全站分享视图也就失去了意义。
//
// 这是权限扩张动作(可撤销他人创建的链接),故审计动作单独区分为
// share_admin_revoke;service 层的 ShareService.Delete 已允许 admin 操作任意分享。
func (h *ShareHandler) AdminDeleteShare(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	idStr := c.Param("id")
	shareID, err := strconv.ParseInt(idStr, 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的分享 ID"))
		return
	}

	// 审计快照必须在删除**之前**取:分享一删,node_id 就无从查起了。
	nodePath, ownerID := h.svc.ShareAuditInfo(c.Request.Context(), shareID)

	if err := h.svc.Delete(c.Request.Context(), user, shareID); err != nil {
		handleShareError(c, err)
		return
	}

	h.auditShare(c, auditActionShareAdminRevoke, nodePath,
		fmt.Sprintf("shareId=%d ownerId=%d", shareID, ownerID))

	c.JSON(http.StatusOK, response.OK(nil))
}

// adminShareBatchReq 批量撤销请求 DTO(与 trashRestoreReq 同为 string 数组:
// Snowflake ID 超出 JS 安全整数上限,前端一律以字符串回传)。
type adminShareBatchReq struct {
	IDs []string `json:"ids" binding:"required,min=1,dive,required"`
}

// AdminBatchDeleteShares 批量撤销分享。POST /admin/shares/batch-revoke
//
// 逐条走与单个撤销完全相同的 Delete 路径与审计动作(share_admin_revoke),
// 不另开旁路;单条失败不影响其余,响应回报成功/失败计数,便于前端如实提示
// —— 把部分失败当成全部成功会让管理员以为敏感链接都撤掉了。
func (h *ShareHandler) AdminBatchDeleteShares(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	var req adminShareBatchReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	deleted := 0
	failed := 0
	for _, idStr := range req.IDs {
		shareID, err := strconv.ParseInt(idStr, 10, 64)
		if err != nil {
			failed++
			continue
		}

		// 审计快照必须在删除**之前**取(同 AdminDeleteShare):分享一删,node_id 无从查起。
		nodePath, ownerID := h.svc.ShareAuditInfo(c.Request.Context(), shareID)

		if err := h.svc.Delete(c.Request.Context(), user, shareID); err != nil {
			failed++
			continue
		}

		h.auditShare(c, auditActionShareAdminRevoke, nodePath,
			fmt.Sprintf("shareId=%d ownerId=%d", shareID, ownerID))
		deleted++
	}

	c.JSON(http.StatusOK, response.OK(gin.H{"deleted": deleted, "failed": failed}))
}

// auditShare 记录分享的关键操作审计(创建 / 修改 / 撤销 / 管理员撤销)。
//
// 尽力而为:未注入仓储或写入失败都只告警,绝不因审计失败阻断已生效的业务操作
// (与 ACLHandler.auditACL / AuthService.recordLog 的策略一致)。
//
// 刻意不记录 token 原文:token 是访问凭证,落库等于把凭证塞进日志表 ——
// 需要定位具体链接时用 detail 里的 shareId 关联即可。
func (h *ShareHandler) auditShare(c *gin.Context, action, resource, detail string) {
	if h.audit == nil {
		return
	}
	actorID := middleware.GetUserID(c)
	entry := &models.SecurityLog{
		UserID:   actorID,
		Username: h.svc.UsernameOf(c.Request.Context(), actorID),
		Action:   action,
		Resource: truncateRunes(resource, maxAuditResourceLen),
		IP:       c.ClientIP(),
		UA:       c.Request.UserAgent(),
		Status:   "success",
		Detail:   truncateRunes(detail, maxAuditResourceLen),
	}
	if err := h.audit.Create(c.Request.Context(), entry); err != nil {
		logger.Warn("share: audit log write failed",
			zap.String("action", action),
			zap.Int64("user_id", actorID),
			zap.Error(err))
	}
}

// truncateRunes 按字符(而非字节)截断,避免把多字节字符切成非法 UTF-8
// (PostgreSQL 会拒绝非法 UTF-8 的写入)。与 ACLHandler 的审计截断同口径。
func truncateRunes(s string, max int) string {
	if max <= 0 || utf8.RuneCountInString(s) <= max {
		return s
	}
	return string([]rune(s)[:max])
}

// UpdateShare 更新分享。PATCH /shares/:id
func (h *ShareHandler) UpdateShare(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	idStr := c.Param("id")
	shareID, err := strconv.ParseInt(idStr, 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的分享 ID"))
		return
	}

	var req request.ShareUpdateReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	var maxDownloads *int32
	if req.MaxDownloads != nil {
		v := int32(*req.MaxDownloads)
		maxDownloads = &v
	}

	if err := h.svc.Update(c.Request.Context(), user, shareID, service.ShareUpdateReq{
		Remark:       req.Remark,
		Password:     req.Password,
		ExpireAt:     req.ExpireAt,
		MaxDownloads: maxDownloads,
	}); err != nil {
		handleShareError(c, err)
		return
	}

	// 修改分享会改变"谁能访问"或"访问多久",属关键操作。只记字段名,不记密码明文。
	changed := make([]string, 0, 4)
	if req.Remark != nil {
		changed = append(changed, "remark")
	}
	if req.Password != nil {
		changed = append(changed, "password")
	}
	if req.ExpireAt != nil {
		changed = append(changed, "expireAt")
	}
	if req.MaxDownloads != nil {
		changed = append(changed, "maxDownloads")
	}
	nodePath, _ := h.svc.ShareAuditInfo(c.Request.Context(), shareID)
	h.auditShare(c, auditActionShareUpdate, nodePath,
		fmt.Sprintf("shareId=%d fields=%s", shareID, strings.Join(changed, ",")))

	c.JSON(http.StatusOK, response.OK(nil))
}

// DeleteShare 取消分享。DELETE /shares/:id
func (h *ShareHandler) DeleteShare(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	idStr := c.Param("id")
	shareID, err := strconv.ParseInt(idStr, 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的分享 ID"))
		return
	}

	// 审计快照必须在删除**之前**取:分享一删,node_id 就无从查起了。
	nodePath, _ := h.svc.ShareAuditInfo(c.Request.Context(), shareID)

	if err := h.svc.Delete(c.Request.Context(), user, shareID); err != nil {
		handleShareError(c, err)
		return
	}

	h.auditShare(c, auditActionShareRevoke, nodePath, fmt.Sprintf("shareId=%d", shareID))

	c.JSON(http.StatusOK, response.OK(nil))
}

// ============================================================================
// 公开访问(无需登录)
// ============================================================================

// GetShareInfo 校验 token,返回元信息 + 是否需密码。GET /s/:token
func (h *ShareHandler) GetShareInfo(c *gin.Context) {
	token := c.Param("token")
	if token == "" {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "token 缺失"))
		return
	}

	info, err := h.svc.GetShareInfo(c.Request.Context(), token)
	if err != nil {
		handleShareError(c, err)
		return
	}

	dto := response.ShareInfoDTO{
		Name:         info.Name,
		IsDir:        info.IsDir,
		NeedPassword: info.NeedPassword,
	}
	if info.ExpireAt != nil {
		dto.ExpireAt = info.ExpireAt.Format(time.RFC3339)
	}

	c.JSON(http.StatusOK, response.OK(dto))
}

// VerifyShare 提交密码验证。POST /s/:token/verify
// 验证成功后下发短期访问 cookie,后续同 token 免密。
func (h *ShareHandler) VerifyShare(c *gin.Context) {
	token := c.Param("token")
	if token == "" {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "token 缺失"))
		return
	}

	var req request.ShareVerifyReq
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	// 传入 gin 已校验的 ClientIP,用于公开密码端点的防爆破锁定
	session, err := h.svc.Verify(c.Request.Context(), token, req.Password, c.ClientIP())
	if err != nil {
		handleShareError(c, err)
		return
	}

	// 验证成功,设置 cookie(session 非空时)
	if session != "" {
		cookieName := shareCookiePrefix + token
		// 按 PublicURL 协议设置 Secure;显式设置 SameSite=Lax
		secure := strings.HasPrefix(h.svc.PublicURL(), "https")
		c.SetSameSite(http.SameSiteLaxMode)
		c.SetCookie(cookieName, session, shareCookieMaxAge, shareCookiePath, "", secure, true)
	}

	// 必须返回 {verified:true} 而不能用 OK(nil):响应体的 data 字段会被
	// omitempty 整体省略,前端读 result.verified 得到 undefined 并抛 TypeError,
	// 最终被 catch 吞成"验证失败"——正确密码也进不去。
	c.JSON(http.StatusOK, response.OK(response.ShareVerifyResultDTO{Verified: true}))
}

// ListShareDir 浏览分享目录。GET /s/:token/list?path=
func (h *ShareHandler) ListShareDir(c *gin.Context) {
	token := c.Param("token")
	if token == "" {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "token 缺失"))
		return
	}

	// 优先从 cookie 获取已验证的 session,其次从 query 参数获取 password
	password := resolveSharePassword(c, token, h.svc)

	// 分享目录列表：path 可为空（表示分享根目录）
	var req shareListReq
	if err := c.ShouldBindQuery(&req); err != nil {
		response.RespondParamError(c, err)
		return
	}

	opts := repository.ListOptions{
		Page:     req.Page,
		PageSize: req.PageSize,
	}
	path := c.Query("path")
	result, err := h.svc.ListSharedDir(c.Request.Context(), token, password, path, c.ClientIP(), opts)
	if err != nil {
		handleShareError(c, err)
		return
	}

	items := make([]response.FileNodeDTO, 0, len(result.Items))
	for _, item := range result.Items {
		dto := toFileNodeDTO(item.Node, item.Perms)
		// 匿名端点:不得回传属主标识(ownerId 会泄露分享者的用户 ID),
		// 且路径已在 service 层改写为相对分享根(见 resolveShareSubPath)。
		dto.OwnerID = ""
		items = append(items, dto)
	}

	c.JSON(http.StatusOK, response.OK(response.FileListResult{
		Items: items,
		Total: result.Total,
	}))
}

// ShareDownload 分享下载。GET /s/:token/download?path=&as=
// 需密码访问的分享必须先经 POST /s/:token/verify 校验(下发 verify cookie),
// 后续请求由该 cookie 免密;不再支持通过 query 参数传密码。
func (h *ShareHandler) ShareDownload(c *gin.Context) {
	token := c.Param("token")
	if token == "" {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "token 缺失"))
		return
	}

	// 优先从 cookie 获取已验证的 session
	password := resolveSharePassword(c, token, h.svc)

	p := c.Query("path")
	as := c.Query("as")

	// 传入 gin 已校验的 ClientIP,避免 service 层无条件信任 X-Forwarded-For
	if err := h.dlSvc.DownloadSharedWithIP(c.Request.Context(), token, password, p, as, c.ClientIP(), c.Writer, c.Request); err != nil {
		writeError(c.Writer, sanitizeDownloadError(err))
	}
}

// ============================================================================
// 辅助函数
// ============================================================================

// handleShareError 统一处理分享模块错误(委托 respondError 收口,
// 非 ApiError 的内部错误详情只写日志,对外返回通用文案,
// 避免把数据库/存储等内部错误信息泄露给匿名访问者)。
func handleShareError(c *gin.Context, err error) {
	response.RespondError(c, err)
}

// sanitizeDownloadError 将非 ApiError 的内部错误替换为通用文案
// (下载走流式 writeError,无法再改响应体,需在写出前过滤)。
func sanitizeDownloadError(err error) error {
	if err == nil {
		return nil
	}
	var apiErr *response.ApiError
	if errors.As(err, &apiErr) {
		return err
	}
	logger.Warn("share: download internal error", zap.Error(err))
	return response.ErrDatabaseError
}

// resolveSharePassword 解析分享访问凭证：只认 httpOnly 的 verify cookie(session)。
//
// 安全收紧:不再接受 ?password= 查询参数。原因:
//  1. 密码进入 URL 后会被访问日志、Referer、浏览器历史记录留存;
//  2. query 密码通道绕过了 /s/:token/verify 上的失败锁定(防爆破只挂在 verify 端点);
//  3. cookie 命中 Redis session 后无需每请求 bcrypt,性能不受影响。
//
// cookie 缺失或失效时返回空串,客户端应先调 POST /s/:token/verify 重新验证。
func resolveSharePassword(c *gin.Context, token string, svc *service.ShareService) string {
	cookieName := shareCookiePrefix + token
	if session, err := c.Cookie(cookieName); err == nil && session != "" {
		if svc != nil && svc.HasValidSession(c.Request.Context(), token, session) {
			return session
		}
	}
	return ""
}
