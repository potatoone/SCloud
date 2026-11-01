// Package handler 的管理后台 HTTP handler。
//
// admin_handler.go 对应路由:
//   - GET  /admin/users           用户列表(支持 frozen 筛选:默认仅活跃,可含/仅冻结)
//   - POST /admin/users           创建用户(管理员建号入口)
//   - PATCH /admin/users/:id      修改用户(状态/配额/角色)
//   - DELETE /admin/users/:id     冻结(软删除,可恢复):仅置 frozen_at,不动文件与分享
//   - POST /admin/users/:id/restore  恢复(解冻)被冻结用户
//   - GET  /admin/groups          组列表
//   - POST /admin/groups          创建组
//   - GET  /admin/groups/:id/members  组成员分页列表
//   - GET  /admin/storage         存储后端列表
//   - POST /admin/storage         新增存储后端
//   - PATCH /admin/storage/:id    修改存储后端
//   - GET  /admin/org-sync/status  上次同步结果
//   - POST /admin/org-sync/run    手动触发同步
//   - GET  /admin/org-sync/config  查看同步配置
//   - PATCH /admin/org-sync/config 更新同步配置
package handler

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/pagination"
	"scloud/internal/repository"
	"scloud/internal/service"
	"scloud/internal/storage"
)

// AdminHandler 管理后台 HTTP handler。
type AdminHandler struct {
	adminSvc   *service.AdminService
	orgSyncSvc *service.OrgSyncService
}

// NewAdminHandler 创建 AdminHandler 实例。
func NewAdminHandler(adminSvc *service.AdminService, orgSyncSvc *service.OrgSyncService) *AdminHandler {
	return &AdminHandler{adminSvc: adminSvc, orgSyncSvc: orgSyncSvc}
}

// ============================================================================
// 用户管理
// ============================================================================

// ListUsers 用户列表(分页)。
// GET /admin/users?page=&pageSize=&sort=&order=&q=
//
// q 为用户名/邮箱关键字筛选(大小写不敏感,走索引前缀匹配)。注意参数名是 q
// 而非 keyword:写成 keyword 会被静默忽略,调用方看到未筛选的"全部用户"却以为
// 筛选生效了 —— 分页场景下这会让人在首页找不到目标用户。
func (h *AdminHandler) ListUsers(c *gin.Context) {
	var params pagination.Params
	if err := c.ShouldBindQuery(&params); err != nil {
		response.RespondParamError(c, err)
		return
	}
	params.Normalize()

	// 筛选参数。非法值一律 400:静默忽略会让管理员看到未筛选的"全部用户",
	// 却以为筛选生效了。
	filter := &repository.UserFilter{
		Keyword: c.Query("q"),
		Role:    "",
	}

	status, err := parseUserStatusQuery(c.Query("status"))
	if err != nil {
		response.RespondParamError(c, err)
		return
	}
	filter.Status = status

	role, err := parseUserRoleQuery(c.Query("role"))
	if err != nil {
		response.RespondParamError(c, err)
		return
	}
	filter.Role = role

	// 冻结筛选(软删除维度,与 status 禁用正交):
	// 空 / "0" = 仅活跃(默认隐藏冻结); "1" / "all" = 含冻结; "2" / "frozen" / "only" = 仅冻结。
	switch c.Query("frozen") {
	case "1", "all":
		filter.Frozen = 1
	case "2", "frozen", "only":
		filter.Frozen = 2
	default:
		filter.Frozen = 0
	}

	createdFrom, err := parseTimeBound(c.Query("createdFrom"), false)
	if err != nil {
		response.RespondParamError(c, err)
		return
	}
	createdTo, err := parseTimeBound(c.Query("createdTo"), true)
	if err != nil {
		response.RespondParamError(c, err)
		return
	}
	filter.CreatedFrom = createdFrom
	filter.CreatedTo = createdTo

	opts := repository.ListOptions{
		Page:       params.Page,
		PageSize:   params.PageSize,
		Sort:       c.DefaultQuery("sort", "created_at"),
		Order:      c.DefaultQuery("order", "asc"),
		UserFilter: filter,
	}

	users, total, err := h.adminSvc.ListUsers(c.Request.Context(), opts)
	if err != nil {
		response.RespondError(c, err)
		return
	}

	dtos := make([]adminUserDTO, 0, len(users))
	for _, u := range users {
		dtos = append(dtos, toAdminUserDTO(u))
	}
	c.JSON(http.StatusOK, response.OK(pagination.NewResult(dtos, total, params)))
}

// UpdateUser 修改用户(状态/配额/角色)。
// PATCH /admin/users/:id
func (h *AdminHandler) UpdateUser(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的用户 ID"))
		return
	}

	var req struct {
		// P1-2: 状态接受字符串(active/disabled),与前端交互一致。
		Status     *string `json:"status"`
		QuotaBytes *int64  `json:"quotaBytes"`
		Role       *string `json:"role"`
	}
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	ctx := c.Request.Context()

	// 三个字段一次原子更新(单条 UPDATE),避免此前三次独立 UPDATE 的非原子中间态。
	// operatorID 传入当前管理员 ID,供服务层阻断"自降级"(P1-5)。
	op := currentUser(c)
	if op == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未认证"))
		return
	}
	if err := h.adminSvc.UpdateUserFields(ctx, op.UserID, id, req.Status, req.QuotaBytes, req.Role); err != nil {
		handleAdminError(c, err)
		return
	}

	// 返回更新后的用户信息
	user, err := h.adminSvc.GetUser(ctx, id)
	if err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(toAdminUserDTO(user)))
}

// UnlockUserLogin 清除用户的登录失败锁定。
// POST /admin/users/:id/unlock
//
// 登录锁定以用户名为键,可被"知道用户名 + 5 次错误密码"恶意触发成拒绝服务,
// 账号主人拿着正确密码也进不来(R8 P2-8)。本端点给管理员一个即时补救通道,
// 操作写入安全审计日志。
func (h *AdminHandler) UnlockUserLogin(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的用户 ID"))
		return
	}
	op := currentUser(c)
	if op == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未认证"))
		return
	}
	if err := h.adminSvc.UnlockUserLogin(c.Request.Context(), op.UserID, id); err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(gin.H{"unlocked": true}))
}

// CreateUser 创建用户(管理员建号入口)。
// POST /admin/users
func (h *AdminHandler) CreateUser(c *gin.Context) {
	var req struct {
		Username   string `json:"username"`
		Password   string `json:"password"`
		Email      string `json:"email"`
		Role       string `json:"role"`
		Status     int16  `json:"status"`
		QuotaBytes *int64 `json:"quotaBytes"`
	}
	if err := response.BindJSON(c, &req); err != nil {
		return
	}
	if strings.TrimSpace(req.Username) == "" {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "用户名不能为空"))
		return
	}
	if req.Password == "" {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "密码不能为空"))
		return
	}

	user, err := h.adminSvc.CreateUser(c.Request.Context(), service.CreateUserReq{
		Username:   req.Username,
		Password:   req.Password,
		Email:      req.Email,
		Role:       req.Role,
		Status:     req.Status,
		QuotaBytes: req.QuotaBytes,
	})
	if err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusCreated, response.OK(toAdminUserDTO(user)))
}

// FreezeUser 软删除(冻结)用户。
// DELETE /admin/users/:id
// 仅置 frozen_at 时间戳,个人空间与分享原样保留,可经 /restore 恢复。
func (h *AdminHandler) FreezeUser(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的用户 ID"))
		return
	}
	op := currentUser(c)
	if op == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未认证"))
		return
	}
	if err := h.adminSvc.FreezeUser(c.Request.Context(), op.UserID, id); err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(nil))
}

// RestoreUser 恢复(解冻)被冻结的用户。
// POST /admin/users/:id/restore
func (h *AdminHandler) RestoreUser(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的用户 ID"))
		return
	}
	op := currentUser(c)
	if op == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未认证"))
		return
	}
	if err := h.adminSvc.RestoreUser(c.Request.Context(), op.UserID, id); err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(nil))
}

// ============================================================================
// 组管理
// ============================================================================

// ListGroups 组列表。
// GET /admin/groups
func (h *AdminHandler) ListGroups(c *gin.Context) {
	groups, err := h.adminSvc.ListGroups(c.Request.Context())
	if err != nil {
		// 统一走错误收口:内部错误详情只写日志,不对客户端回传 err.Error()。
		response.RespondError(c, err)
		return
	}
	dtos := make([]groupDTO, 0, len(groups))
	for _, g := range groups {
		dtos = append(dtos, toGroupDTO(g))
	}
	c.JSON(http.StatusOK, response.OK(dtos))
}

// CreateGroup 创建组。
// POST /admin/groups
func (h *AdminHandler) CreateGroup(c *gin.Context) {
	var req struct {
		Name string `json:"name" binding:"required,min=1,max=64"`
	}
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	g, err := h.adminSvc.CreateGroup(c.Request.Context(), req.Name)
	if err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(toGroupDTO(g)))
}

// DeleteGroup 删除组。
// DELETE /admin/groups/:id
func (h *AdminHandler) DeleteGroup(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的组 ID"))
		return
	}

	if err := h.adminSvc.DeleteGroup(c.Request.Context(), id); err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(nil))
}

// AddUserToGroup 将用户加入组。
// POST /admin/groups/:id/members
func (h *AdminHandler) AddUserToGroup(c *gin.Context) {
	groupID, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的组 ID"))
		return
	}

	// userId 取字符串:该字段来自管理页用户列表的 AdminUser.ID,后端 DTO 以
	// strconv.FormatInt 下发(Snowflake 超出 JS 安全整数上限 2^53),因此请求体里
	// 也是字符串。此处声明为 int64 会让 encoding/json 以
	// "cannot unmarshal string into int64" 失败 —— 该接口此前恒返回 400,
	// "把用户加入组"从未成功,进而使组级 ACL 无法落地。
	var req struct {
		UserID string `json:"userId" binding:"required"`
	}
	if err := response.BindJSON(c, &req); err != nil {
		return
	}
	userID, err := strconv.ParseInt(req.UserID, 10, 64)
	if err != nil || userID <= 0 {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的用户 ID"))
		return
	}

	if err := h.adminSvc.AddUserToGroup(c.Request.Context(), userID, groupID); err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(nil))
}

// ListGroupMembers 分页查询组成员(含用户基础信息)。
// GET /admin/groups/:id/members?page=&page_size=&keyword=
// 契约: page 从 1 开始,page_size 默认 50;响应 {total, items}。
func (h *AdminHandler) ListGroupMembers(c *gin.Context) {
	groupID, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的组 ID"))
		return
	}
	page, _ := strconv.Atoi(c.DefaultQuery("page", "1"))
	pageSize, _ := strconv.Atoi(c.DefaultQuery("page_size", "50"))
	keyword := c.Query("keyword")

	users, total, err := h.adminSvc.ListGroupMembers(c.Request.Context(), groupID, page, pageSize, keyword)
	if err != nil {
		handleAdminError(c, err)
		return
	}

	items := make([]adminUserDTO, 0, len(users))
	for _, u := range users {
		items = append(items, toAdminUserDTO(u))
	}
	c.JSON(http.StatusOK, response.OK(gin.H{
		"total":    total,
		"items":    items,
		"page":     page,
		"pageSize": pageSize,
	}))
}

// RemoveUserFromGroup 将用户移出组。
// DELETE /admin/groups/:id/members/:userId
func (h *AdminHandler) RemoveUserFromGroup(c *gin.Context) {
	groupID, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的组 ID"))
		return
	}
	userID, err := strconv.ParseInt(c.Param("userId"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的用户 ID"))
		return
	}

	if err := h.adminSvc.RemoveUserFromGroup(c.Request.Context(), userID, groupID); err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(nil))
}

// ============================================================================
// 团队空间管理
// ============================================================================

// ListTeamSpaces 团队空间列表(含成员数 / 占用字节)。
// GET /admin/team-spaces
// ListMyTeamSpaces 成员视角的团队空间列表(含本人权限 / 成员数 / 占用)。
// GET /me/team-spaces —— 非管理员可见,仅返回当前用户所属的空间。
func (h *AdminHandler) ListMyTeamSpaces(c *gin.Context) {
	user := currentUser(c)
	if user == nil {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未认证"))
		return
	}
	items, err := h.adminSvc.ListMyTeamSpaces(c.Request.Context(), user.UserID)
	if err != nil {
		response.RespondError(c, err)
		return
	}
	dtos := make([]myTeamSpaceDTO, 0, len(items))
	for _, it := range items {
		dtos = append(dtos, toMyTeamSpaceDTO(it.Space, int64(it.MyPerm), it.MemberCount, it.UsageBytes))
	}
	c.JSON(http.StatusOK, response.OK(dtos))
}

func (h *AdminHandler) ListTeamSpaces(c *gin.Context) {
	summaries, err := h.adminSvc.ListTeamSpaces(c.Request.Context())
	if err != nil {
		response.RespondError(c, err)
		return
	}
	dtos := make([]teamSpaceDTO, 0, len(summaries))
	for _, sum := range summaries {
		dtos = append(dtos, toTeamSpaceDTO(sum.Space, sum.MemberCount, sum.UsageBytes))
	}
	c.JSON(http.StatusOK, response.OK(dtos))
}

// CreateTeamSpace 创建团队空间。归属人为当前管理员。
// POST /admin/team-spaces
func (h *AdminHandler) CreateTeamSpace(c *gin.Context) {
	var req struct {
		Name        string `json:"name" binding:"required,min=1,max=64"`
		Description string `json:"description"`
		Icon        string `json:"icon" binding:"max=64"`
	}
	if err := response.BindJSON(c, &req); err != nil {
		return
	}
	owner := currentUser(c)
	ts, err := h.adminSvc.CreateTeamSpace(c.Request.Context(), req.Name, req.Description, req.Icon, owner.UserID)
	if err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(toTeamSpaceDTO(ts, 0, 0)))
}

// UpdateTeamSpace 更新团队空间(名称/描述)。
// PATCH /admin/team-spaces/:id
func (h *AdminHandler) UpdateTeamSpace(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的空间 ID"))
		return
	}
	var req struct {
		Name        string `json:"name" binding:"required,min=1,max=64"`
		Description string `json:"description"`
		Icon        string `json:"icon" binding:"max=64"`
	}
	if err := response.BindJSON(c, &req); err != nil {
		return
	}
	ts, err := h.adminSvc.UpdateTeamSpace(c.Request.Context(), id, req.Name, req.Description, req.Icon)
	if err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(toTeamSpaceDTO(ts, 0, 0)))
}

// DeleteTeamSpace 删除团队空间。
// DELETE /admin/team-spaces/:id
func (h *AdminHandler) DeleteTeamSpace(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的空间 ID"))
		return
	}
	if err := h.adminSvc.DeleteTeamSpace(c.Request.Context(), currentUser(c), id); err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(nil))
}

// ListTeamSpaceMembers 分页查询空间成员(含用户基础信息)。
// GET /admin/team-spaces/:id/members?page=&page_size=&keyword=
func (h *AdminHandler) ListTeamSpaceMembers(c *gin.Context) {
	spaceID, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的空间 ID"))
		return
	}
	page, _ := strconv.Atoi(c.DefaultQuery("page", "1"))
	pageSize, _ := strconv.Atoi(c.DefaultQuery("page_size", "50"))
	keyword := c.Query("keyword")

	members, total, err := h.adminSvc.ListTeamSpaceMembers(c.Request.Context(), spaceID, page, pageSize, keyword)
	if err != nil {
		handleAdminError(c, err)
		return
	}
	items := make([]teamSpaceMemberDTO, 0, len(members))
	for _, m := range members {
		items = append(items, teamSpaceMemberDTO{
			adminUserDTO: toAdminUserDTO(m.User),
			Perm:         int(m.Perm),
		})
	}
	c.JSON(http.StatusOK, response.OK(gin.H{
		"total":    total,
		"items":    items,
		"page":     page,
		"pageSize": pageSize,
	}))
}

// AddUserToTeamSpace 将用户加入团队空间。
// POST /admin/team-spaces/:id/members  { userId, perm? }
//
// perm 可选:缺省(0)时由服务层套用默认掩码(Read|Write|Upload|Download)。
func (h *AdminHandler) AddUserToTeamSpace(c *gin.Context) {
	spaceID, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的空间 ID"))
		return
	}
	var req struct {
		UserID string `json:"userId" binding:"required"`
		Perm   int    `json:"perm"`
	}
	if err := response.BindJSON(c, &req); err != nil {
		return
	}
	userID, err := strconv.ParseInt(req.UserID, 10, 64)
	if err != nil || userID <= 0 {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的用户 ID"))
		return
	}
	if err := h.adminSvc.AddUserToTeamSpace(c.Request.Context(), userID, spaceID, int16(req.Perm)); err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(nil))
}

// UpdateTeamSpaceMember 调整已有成员的空间权限位掩码。
// PATCH /admin/team-spaces/:id/members/:userId  { perm }
//
// 不是成员时返回 404 —— "调整权限"不该有"顺手新增成员"的副作用。
func (h *AdminHandler) UpdateTeamSpaceMember(c *gin.Context) {
	spaceID, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的空间 ID"))
		return
	}
	userID, err := strconv.ParseInt(c.Param("userId"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的用户 ID"))
		return
	}
	var req struct {
		Perm int `json:"perm"`
	}
	if err := response.BindJSON(c, &req); err != nil {
		return
	}
	if err := h.adminSvc.UpdateTeamSpaceMemberPerm(c.Request.Context(), userID, spaceID, int16(req.Perm)); err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(nil))
}

// RemoveUserFromTeamSpace 将用户移出团队空间。
// DELETE /admin/team-spaces/:id/members/:userId
func (h *AdminHandler) RemoveUserFromTeamSpace(c *gin.Context) {
	spaceID, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的空间 ID"))
		return
	}
	userID, err := strconv.ParseInt(c.Param("userId"), 10, 64)
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "无效的用户 ID"))
		return
	}
	if err := h.adminSvc.RemoveUserFromTeamSpace(c.Request.Context(), userID, spaceID); err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(nil))
}

// ============================================================================
// 存储后端管理
// ============================================================================

// ListStorage 存储后端列表。
// GET /admin/storage
func (h *AdminHandler) ListStorage(c *gin.Context) {
	backends, err := h.adminSvc.ListStorageBackends(c.Request.Context())
	if err != nil {
		// 统一走错误收口:内部错误详情只写日志,不对客户端回传 err.Error()。
		response.RespondError(c, err)
		return
	}
	dtos := make([]storageBackendDTO, 0, len(backends))
	for _, sb := range backends {
		dtos = append(dtos, toStorageBackendDTO(sb))
	}
	c.JSON(http.StatusOK, response.OK(dtos))
}

// CreateStorage 新增存储后端。
// POST /admin/storage
func (h *AdminHandler) CreateStorage(c *gin.Context) {
	var req struct {
		ID        string         `json:"id" binding:"required,min=1,max=32"`
		Name      string         `json:"name" binding:"required,min=1,max=64"`
		Driver    string         `json:"driver" binding:"required,min=1,max=16"`
		MountPath string         `json:"mountPath" binding:"required,min=1,max=256"`
		Config    map[string]any `json:"config"`
		IsDefault bool           `json:"isDefault"`
	}
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	sb, err := h.adminSvc.CreateStorageBackend(
		c.Request.Context(),
		req.ID, req.Name, req.Driver, req.MountPath,
		req.Config, req.IsDefault,
	)
	if err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(toStorageBackendDTO(sb)))
}

// UpdateStorage 修改存储后端。
// PATCH /admin/storage/:id
func (h *AdminHandler) UpdateStorage(c *gin.Context) {
	id := c.Param("id")
	if id == "" {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "缺少存储后端 ID"))
		return
	}

	// 指针字段区分"未传"(nil,不修改)与"显式清空"(空串/false)。
	var req struct {
		Name      *string        `json:"name"`
		MountPath *string        `json:"mountPath"`
		Config    map[string]any `json:"config"`
		IsDefault *bool          `json:"isDefault"`
	}
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	sb, err := h.adminSvc.UpdateStorageBackend(
		c.Request.Context(),
		id, req.Name, req.MountPath,
		req.Config, req.IsDefault,
	)
	if err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(toStorageBackendDTO(sb)))
}

// DeleteStorage 删除存储后端。
// DELETE /admin/storage/:id
func (h *AdminHandler) DeleteStorage(c *gin.Context) {
	id := c.Param("id")
	if id == "" {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "缺少存储后端 ID"))
		return
	}

	if err := h.adminSvc.DeleteStorageBackend(c.Request.Context(), id); err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(nil))
}

// ============================================================================
// 组织同步
// ============================================================================

// GetOrgSyncStatus 上次同步结果(时间/变更数/错误)。
// GET /admin/org-sync/status
func (h *AdminHandler) GetOrgSyncStatus(c *gin.Context) {
	status, err := h.orgSyncSvc.GetStatus(c.Request.Context())
	if err != nil {
		// 统一走错误收口:内部错误详情只写日志,不对客户端回传 err.Error()。
		response.RespondError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(status))
}

// RunOrgSync 手动触发一次同步。
// POST /admin/org-sync/run
func (h *AdminHandler) RunOrgSync(c *gin.Context) {
	if err := h.orgSyncSvc.RunSync(c.Request.Context()); err != nil {
		handleAdminError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(gin.H{"message": "同步已触发"}))
}

// GetOrgSyncConfig 查看同步配置(driver/interval)。
// GET /admin/org-sync/config
func (h *AdminHandler) GetOrgSyncConfig(c *gin.Context) {
	cfg := h.orgSyncSvc.GetConfig()
	c.JSON(http.StatusOK, response.OK(cfg))
}

// UpdateOrgSyncConfig 更新同步配置。
// PATCH /admin/org-sync/config
func (h *AdminHandler) UpdateOrgSyncConfig(c *gin.Context) {
	var req struct {
		Enabled         *bool  `json:"enabled"`
		Driver          string `json:"driver"`
		Interval        string `json:"interval"`
		AutoCreateUser  *bool  `json:"autoCreateUser"`
		DefaultRole     string `json:"defaultRole"`
		DefaultQuota    *int64 `json:"defaultQuota"`
		DefaultDeptPath string `json:"defaultDeptPath"`
	}
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	// 空串的 driver/interval/defaultRole/defaultDeptPath 视为"不修改"
	// (由 UpdateConfig 内部空值保护实现,避免空串覆盖现有配置);
	// 需要显式清空/关闭的字段为指针类型(enabled/autoCreateUser/defaultQuota)。
	h.orgSyncSvc.UpdateConfig(
		req.Driver, req.Interval, req.DefaultRole, req.DefaultDeptPath,
		req.Enabled, req.AutoCreateUser, req.DefaultQuota,
	)
	c.JSON(http.StatusOK, response.OK(h.orgSyncSvc.GetConfig()))
}

// ============================================================================
// 辅助函数
// ============================================================================

// handleAdminError 统一处理管理后台服务返回的错误(委托 respondError 收口,
// 非 ApiError 的内部错误详情只写日志,对外返回通用文案)。
func handleAdminError(c *gin.Context, err error) {
	response.RespondError(c, err)
}

// adminUserDTO 管理后台用户 DTO(含管理字段)。
type adminUserDTO struct {
	ID         string `json:"id"`
	Username   string `json:"username"`
	Nickname   string `json:"nickname,omitempty"`
	Email      string `json:"email,omitempty"`
	Role       string `json:"role"`
	Status     int    `json:"status"`
	Frozen     bool   `json:"frozen"`
	UsedBytes  int64  `json:"usedBytes"`
	QuotaBytes int64  `json:"quotaBytes,omitempty"`
	CreatedAt  string `json:"createdAt"`
	UpdatedAt  string `json:"updatedAt"`
	// 字段名与 createdAt / updatedAt 对齐:此前叫 lastLogin,而前端类型声明的是
	// lastLoginAt(且从未被使用过,所以一直没暴露)。本轮管理端"最近登录"列上线后
	// 这个错位会表现为该列永远显示"从未登录"。
	LastLogin string `json:"lastLoginAt,omitempty"`
}

// toAdminUserDTO 将 models.User 转换为 adminUserDTO。
func toAdminUserDTO(u *models.User) adminUserDTO {
	dto := adminUserDTO{
		ID:         strconv.FormatInt(u.ID, 10),
		Username:   u.Username,
		Role:       u.Role,
		Status:     int(u.Status),
		Frozen:     u.FrozenAt != nil,
		UsedBytes:  u.UsedBytes,
		QuotaBytes: u.QuotaBytes,
		CreatedAt:  u.CreatedAt.Format(time.RFC3339),
		UpdatedAt:  u.UpdatedAt.Format(time.RFC3339),
	}
	if u.Nickname != nil {
		dto.Nickname = *u.Nickname
	}
	if u.Email != nil {
		dto.Email = *u.Email
	}
	if u.LastLogin != nil {
		dto.LastLogin = u.LastLogin.Format(time.RFC3339)
	}
	return dto
}

// groupDTO 用户组 DTO。
type groupDTO struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	CreatedAt string `json:"createdAt"`
}

// toGroupDTO 将 models.Group 转换为 groupDTO。
func toGroupDTO(g *models.Group) groupDTO {
	return groupDTO{
		ID:        strconv.FormatInt(g.ID, 10),
		Name:      g.Name,
		CreatedAt: g.CreatedAt.Format(time.RFC3339),
	}
}

// teamSpaceDTO 团队空间 DTO。
type teamSpaceDTO struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
	// Icon 图标短名(与前端 createIcon 的 ICON_MAP 键同口径);空串 = 客户端用默认图标。
	Icon    string `json:"icon"`
	OwnerID string `json:"ownerId"`
	// RootPath 空间在共享空间下的根目录(如 /shared/<name>)。成员通过该目录节点上的
	// 用户级 ACL 获得访问权;改名不改目录,故它可能不等于 /shared/<当前名称>。
	RootPath    string `json:"rootPath"`
	MemberCount int64  `json:"memberCount"`
	UsageBytes  int64  `json:"usageBytes"`
	CreatedAt   string `json:"createdAt"`
	UpdatedAt   string `json:"updatedAt"`
}

// teamSpaceMemberDTO 空间成员条目 = 用户信息 + 该成员在空间根目录上的权限位掩码。
// 内嵌 adminUserDTO 而非另起一套字段:用户字段的口径(时间格式 / omitempty)只维护一处。
type teamSpaceMemberDTO struct {
	adminUserDTO
	Perm int `json:"perm"`
}

// toTeamSpaceDTO 将 models.TeamSpace 与统计值转换为 teamSpaceDTO。
// memberCount / usageBytes 由调用方提供(创建/更新时传 0,列表时传真实值)。
// myTeamSpaceDTO 成员视角的团队空间 DTO:在 teamSpaceDTO 基础上附带"我的权限位掩码"。
// 内嵌 teamSpaceDTO 以复用全部字段与 JSON 序列化口径(成员数 / 占用 / 根目录等一致)。
type myTeamSpaceDTO struct {
	teamSpaceDTO
	// MyPerm 当前请求用户在该空间根目录上的权限位掩码(与 sc_team_space_members.perm 同口径)。
	MyPerm int16 `json:"myPerm"`
}

// toMyTeamSpaceDTO 将空间元信息与本人权限 / 统计值转换为 myTeamSpaceDTO。
func toMyTeamSpaceDTO(ts *models.TeamSpace, myPerm, memberCount, usageBytes int64) myTeamSpaceDTO {
	return myTeamSpaceDTO{
		teamSpaceDTO: toTeamSpaceDTO(ts, memberCount, usageBytes),
		MyPerm:       int16(myPerm),
	}
}

func toTeamSpaceDTO(ts *models.TeamSpace, memberCount, usageBytes int64) teamSpaceDTO {
	return teamSpaceDTO{
		ID:          strconv.FormatInt(ts.ID, 10),
		Name:        ts.Name,
		Description: ts.Description,
		Icon:        ts.Icon,
		OwnerID:     strconv.FormatInt(ts.OwnerID, 10),
		RootPath:    ts.RootPath,
		MemberCount: memberCount,
		UsageBytes:  usageBytes,
		CreatedAt:   ts.CreatedAt.Format(time.RFC3339),
		UpdatedAt:   ts.UpdatedAt.Format(time.RFC3339),
	}
}

// storageBackendDTO 存储后端 DTO(敏感字段已脱敏)。
type storageBackendDTO struct {
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	Driver    string          `json:"driver"`
	Config    json.RawMessage `json:"config"`
	MountPath string          `json:"mountPath"`
	IsDefault bool            `json:"isDefault"`
	CreatedAt string          `json:"createdAt"`
}

// toStorageBackendDTO 将 models.StorageBackend 转换为 storageBackendDTO。
// 敏感字段(accessKey/secretKey/password)替换为 "__encrypted__"。
func toStorageBackendDTO(sb *models.StorageBackend) storageBackendDTO {
	dto := storageBackendDTO{
		ID:        sb.ID,
		Name:      sb.Name,
		Driver:    sb.Driver,
		MountPath: sb.MountPath,
		IsDefault: sb.IsDefault,
		CreatedAt: sb.CreatedAt.Format(time.RFC3339),
	}

	// 脱敏配置中的敏感字段
	if len(sb.Config) > 0 {
		var cfg map[string]any
		if err := json.Unmarshal(sb.Config, &cfg); err == nil {
			for _, field := range storage.SensitiveFieldsForDriver(sb.Driver) {
				if _, exists := cfg[field]; exists {
					cfg[field] = "__encrypted__"
				}
			}
			if masked, err := json.Marshal(cfg); err == nil {
				dto.Config = masked
			}
		} else {
			dto.Config = json.RawMessage(sb.Config)
		}
	}
	return dto
}
