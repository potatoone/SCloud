package tasks

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/hibiken/asynq"
	"go.uber.org/zap"

	"scloud/internal/cache"
	"scloud/internal/config"
	"scloud/internal/models"
	"scloud/internal/pkg/logger"
	usernameutil "scloud/internal/pkg/username"
)

// =============================================================================
// 常量与负载
// =============================================================================

// OrgSyncTaskType 组织架构同步任务的 asynq 任务类型。
const OrgSyncTaskType = "org:sync"

// OrgSyncPayload 组织同步任务的 JSON 负载。
type OrgSyncPayload struct {
	Driver string `json:"driver"` // 同步驱动: ldap | scim | api
}

// =============================================================================
// 同步数据模型(从外部系统拉取的中间结构)
// =============================================================================

// ExternalUser 表示从外部系统(LDAP/SCIM/API)拉取的用户。
type ExternalUser struct {
	ExternalID string   `json:"external_id"` // 外部系统唯一 ID
	Username   string   `json:"username"`    // 用户名(映射到 sc_users.username)
	Email      string   `json:"email"`       // 邮箱
	Nickname   string   `json:"nickname"`    // 显示名
	Groups     []string `json:"groups"`      // 所属组名列表
	Deleted    bool     `json:"deleted"`     // 源端是否已删除
}

// ExternalGroup 表示从外部系统拉取的组。
type ExternalGroup struct {
	ExternalID string `json:"external_id"` // 外部系统唯一 ID
	Name       string `json:"name"`        // 组名(映射到 sc_groups.name)
}

// syncStats 记录一轮同步的变更统计。
type syncStats struct {
	created  int // 新建用户数
	updated  int // 更新用户数
	disabled int // 禁用用户数
	groups   int // 新建组数
}

// =============================================================================
// 同步驱动接口
// =============================================================================

// OrgSyncDriver 定义组织同步数据源驱动接口。
//
// 各 Driver(ldap/scim/api)实现此接口,从外部系统拉取用户与组列表。
// 由 NewOrgSyncDriver 工厂函数根据 config.OrgSyncConfig.Driver 创建。
type OrgSyncDriver interface {
	// PullGroups 拉取外部系统中的全部组。
	PullGroups(ctx context.Context) ([]ExternalGroup, error)
	// PullUsers 拉取外部系统中的全部用户(含已删除标记)。
	PullUsers(ctx context.Context) ([]ExternalUser, error)
}

// NewOrgSyncDriver 根据配置创建同步驱动实例。
//
// 支持的 Driver:
//   - "api":  从自定义 HTTP 接口拉取 JSON
//   - "scim": 从 SCIM 2.0 端点拉取
//   - "ldap": 从 LDAP/AD 拉取(纯 Go LDAP 协议客户端,无需外部依赖)
func NewOrgSyncDriver(cfg config.OrgSyncConfig) (OrgSyncDriver, error) {
	switch cfg.Driver {
	case "api":
		return newAPIDriver(cfg.API), nil
	case "scim":
		return newSCIMDriver(cfg.SCIM), nil
	case "ldap":
		return newLDAPDriver(cfg.LDAP)
	default:
		return nil, fmt.Errorf("org_sync: unknown driver: %s", cfg.Driver)
	}
}

// =============================================================================
// 依赖接口(局部接口,跨模块只走接口)
// =============================================================================

// orgSyncUserRepo 定义同步任务所需的用户仓储接口。
type orgSyncUserRepo interface {
	FindByID(ctx context.Context, id int64) (*models.User, error)
	FindByUsername(ctx context.Context, username string) (*models.User, error)
	Create(ctx context.Context, u *models.User) error
	Update(ctx context.Context, u *models.User) error
	UpdateStatus(ctx context.Context, id int64, status int16) error
}

// orgSyncGroupRepo 定义同步任务所需的组仓储接口。
type orgSyncGroupRepo interface {
	FindAll(ctx context.Context) ([]*models.Group, error)
	Create(ctx context.Context, g *models.Group) error
	FindGroupIDsByUserID(ctx context.Context, userID int64) ([]int64, error)
	AddUserToGroup(ctx context.Context, userID, groupID int64) error
	RemoveUserFromGroup(ctx context.Context, userID, groupID int64) error
}

// orgSyncExtRepo 定义同步任务所需的外部身份仓储接口。
type orgSyncExtRepo interface {
	FindByProviderAndExternalID(ctx context.Context, provider, externalID string) (*models.ExternalIdentity, error)
	// FindByProvider 查询某 provider 下绑定的全部外部身份。
	// 用于"本轮未出现但本地已绑定 → 禁用"的缺失用户对比。
	FindByProvider(ctx context.Context, provider string) ([]*models.ExternalIdentity, error)
	Create(ctx context.Context, ei *models.ExternalIdentity) error
}

// orgSyncSettingChecker 检查系统设置是否开启个人空间创建。
// 避免直接依赖 service 包(防止循环导入),service.SettingService 实现此接口。
type orgSyncSettingChecker interface {
	GetBool(key string, def bool) bool
}

// UserGroupPair 表示一条用户-组关系(用于批量写入)。
type UserGroupPair struct {
	UserID  int64
	GroupID int64
}

// orgSyncBatchUserRepo 可选:批量查询用户能力(消除逐用户 FindByID 的 N+1)。
type orgSyncBatchUserRepo interface {
	// FindUsersByIDs 批量查询用户,返回 id → user 映射(缺失的 id 不出现在 map 中)。
	FindUsersByIDs(ctx context.Context, ids []int64) (map[int64]*models.User, error)
}

// orgSyncBatchGroupRepo 可选:批量读写用户-组关系能力
// (消除逐用户 FindGroupIDsByUserID / AddUserToGroup / RemoveUserFromGroup 的 N+1)。
type orgSyncBatchGroupRepo interface {
	// FindGroupIDsByUserIDs 批量查询多个用户的组 ID,返回 userID → []groupID。
	FindGroupIDsByUserIDs(ctx context.Context, userIDs []int64) (map[int64][]int64, error)
	// AddUserToGroups 批量新增用户-组关系(幂等:已存在的关系忽略)。
	AddUserToGroups(ctx context.Context, pairs []UserGroupPair) error
	// RemoveUserFromGroups 批量删除用户-组关系。
	RemoveUserFromGroups(ctx context.Context, pairs []UserGroupPair) error
}

// =============================================================================
// Handler
// =============================================================================

// SyncRunResult 一轮同步的变更统计(对 service 层导出,供状态上报)。
type SyncRunResult struct {
	Groups   int // 新建组数
	Created  int // 新建用户数
	Updated  int // 更新用户数
	Disabled int // 禁用用户数
}

// SyncRunOptions 控制 SyncRun 的行为差异(定时任务 vs 手动触发)。
type SyncRunOptions struct {
	// DisableMissing 同步完成后是否禁用"本轮源端未出现"的本地绑定用户。
	//   - 定时任务:按系统设置 ORG_SYNC_DISABLE_MISSING(默认 true)决定;
	//   - 手动触发(POST /admin/org-sync/run):保持既有语义,固定 false。
	DisableMissing bool
}

// OrgSyncHandler 组织架构同步任务处理器。
//
// 同步流程:
//  1. 通过 Driver 拉取组列表 → 与本地 sc_groups 对齐(创建新组)。
//  2. 通过 Driver 拉取用户列表 → 与本地 sc_users 对齐:
//     - 新用户:AutoCreateUser=true 则建用户 + 默认角色/配额。
//     - 已有用户:更新 nickname/email/组关系。
//     - 源端已删除:标记 status=0(禁用,不删文件)。
//  3. 按 external_id 去重,保证幂等。
//  4. 写审计日志(同步开始/结束/变更数)。
//
// 调度:周期性(按 OrgSyncConfig.Interval,如 1h)或手动 POST /admin/org-sync/run。
type OrgSyncHandler struct {
	userRepo      orgSyncUserRepo
	groupRepo     orgSyncGroupRepo
	extRepo       orgSyncExtRepo
	driver        OrgSyncDriver
	cfg           config.OrgSyncConfig
	onUserCreated func(ctx context.Context, username string, userID int64)
	// locker 提供跨进程防重入锁(实现为 cache.Redis)。
	// 与 service 版 OrgSyncService 共用同一把锁 scloud:org_sync:running,
	// 保证手动触发(/admin/org-sync/run)与定时任务互斥。nil 时跳过防重入。
	locker orgSyncLocker
	// setting 系统设置检查(可选),用于控制"缺失用户禁用"行为。nil 时默认启用。
	setting orgSyncSettingChecker
	// batchUserRepo / batchGroupRepo 为可选的批量读写依赖,用于消除逐用户 N+1。
	// 未注入时回退为逐条查询(保持既有行为)。
	batchUserRepo  orgSyncBatchUserRepo
	batchGroupRepo orgSyncBatchGroupRepo
}

// orgSyncLocker 跨进程互斥锁所需的最小 Redis 接口。
type orgSyncLocker interface {
	SetNX(ctx context.Context, key string, value any, ttl time.Duration) (bool, error)
	Del(ctx context.Context, keys ...string) (int64, error)
}

// orgSyncLockKey 防重入锁 key,与 service 版 org_sync_service.orgSyncRunningKey 保持一致,
// 统一由 cache/keys.go 定义(避免两处魔法字符串漂移)。
const orgSyncLockKey = cache.KeyOrgSyncRunning

// orgSyncLockTTL 锁 TTL,与 service 版 runningFlagTTL 一致(防 goroutine 崩溃后永久锁定)。
const orgSyncLockTTL = 1 * time.Hour

// WithLocker 注入跨进程防重入锁(通常传入 *cache.Redis)。
func WithLocker(l orgSyncLocker) OrgSyncOption {
	return func(h *OrgSyncHandler) {
		h.locker = l
	}
}

// WithSettingChecker 注入系统设置检查(通常传入 *service.SettingService)。
func WithSettingChecker(s orgSyncSettingChecker) OrgSyncOption {
	return func(h *OrgSyncHandler) {
		h.setting = s
	}
}

// WithBatchUserRepo 注入批量用户查询能力(消除逐用户 N+1)。
func WithBatchUserRepo(r orgSyncBatchUserRepo) OrgSyncOption {
	return func(h *OrgSyncHandler) {
		h.batchUserRepo = r
	}
}

// WithBatchGroupRepo 注入批量用户-组关系读写能力(消除逐用户 N+1)。
func WithBatchGroupRepo(r orgSyncBatchGroupRepo) OrgSyncOption {
	return func(h *OrgSyncHandler) {
		h.batchGroupRepo = r
	}
}

// NewOrgSyncHandler 创建组织同步任务处理器。
//
// 参数:
//   - userRepo:  用户仓储
//   - groupRepo: 组仓储
//   - extRepo:   外部身份仓储
//   - cfg:       组织同步配置(含 AutoCreateUser / DefaultRole / DefaultQuota 等)
//   - driver:    同步驱动实例(由 NewOrgSyncDriver 创建)
func NewOrgSyncHandler(
	userRepo orgSyncUserRepo,
	groupRepo orgSyncGroupRepo,
	extRepo orgSyncExtRepo,
	cfg config.OrgSyncConfig,
	driver OrgSyncDriver,
	opts ...OrgSyncOption,
) *OrgSyncHandler {
	h := &OrgSyncHandler{
		userRepo:  userRepo,
		groupRepo: groupRepo,
		extRepo:   extRepo,
		driver:    driver,
		cfg:       cfg,
	}
	for _, opt := range opts {
		opt(h)
	}
	return h
}

// OrgSyncOption 可选依赖注入函数。
type OrgSyncOption func(*OrgSyncHandler)

// WithOnUserCreated 注入用户创建后回调(由 UserService.OnUserCreated 提供)。
func WithOnUserCreated(fn func(ctx context.Context, username string, userID int64)) OrgSyncOption {
	return func(h *OrgSyncHandler) {
		h.onUserCreated = fn
	}
}

// ProcessTask 实现 asynq.Handler 接口,处理组织架构同步任务。
func (h *OrgSyncHandler) ProcessTask(ctx context.Context, t *asynq.Task) error {
	var p OrgSyncPayload
	if len(t.Payload()) > 0 {
		if err := json.Unmarshal(t.Payload(), &p); err != nil {
			return fmt.Errorf("org_sync: unmarshal payload: %w", asynq.SkipRetry)
		}
	}

	log := logger.L().With(zap.String("driver", h.cfg.Driver))
	log.Info("org_sync: started")

	// 防重入:与 service 版 RunSync 使用同一把 Redis 锁(SETNX + TTL),
	// 手动触发与定时调度互斥。未注入 locker 时退化为单实例行为。
	if h.locker != nil {
		set, err := h.locker.SetNX(ctx, orgSyncLockKey, "1", orgSyncLockTTL)
		if err != nil {
			return fmt.Errorf("org_sync: acquire running lock: %w", err)
		}
		if !set {
			log.Info("org_sync: another sync is running (redis lock held), skip")
			return nil
		}
		defer func() {
			_, _ = h.locker.Del(context.Background(), orgSyncLockKey)
		}()
	}

	// 执行同步(与手动触发入口 service.OrgSyncService 共用同一引擎,消除重复实现)。
	disableMissing := true
	if h.setting != nil {
		disableMissing = h.setting.GetBool("ORG_SYNC_DISABLE_MISSING", true)
	}
	stats, err := h.SyncRun(ctx, SyncRunOptions{DisableMissing: disableMissing})
	if err != nil {
		return err
	}

	log.Info("org_sync: completed",
		zap.Int("groups", stats.Groups),
		zap.Int("created", stats.Created),
		zap.Int("updated", stats.Updated),
		zap.Int("disabled", stats.Disabled))

	return nil
}

// SyncRun 执行一轮完整同步:
// PullGroups → syncGroups → PullUsers → syncUsers →(可选)disableMissingUsers。
//
// 供两个入口共用,消除此前与 service/org_sync_service.go 并存的重复实现:
//   - ProcessTask(定时调度,asynq);
//   - service.OrgSyncService.RunSync(手动触发 POST /admin/org-sync/run)。
//
// 调用方自行负责防重入锁(ProcessTask 用 Redis 锁;service 用 SetNX + 本地原子量)。
func (h *OrgSyncHandler) SyncRun(ctx context.Context, opts SyncRunOptions) (SyncRunResult, error) {
	log := logger.L().With(zap.String("driver", h.cfg.Driver))
	var result SyncRunResult

	// 1. 拉取并同步组。
	extGroups, err := h.driver.PullGroups(ctx)
	if err != nil {
		return result, fmt.Errorf("org_sync: pull groups: %w", err)
	}
	groupMap, s := h.syncGroups(ctx, extGroups)
	result.Groups = s.groups
	log.Info("org_sync: groups synced",
		zap.Int("total", len(extGroups)),
		zap.Int("created", s.groups))

	// 2. 拉取并同步用户。
	extUsers, err := h.driver.PullUsers(ctx)
	if err != nil {
		return result, fmt.Errorf("org_sync: pull users: %w", err)
	}

	// 一次性拉取本地已绑定的全部外部身份(provider 维度),构建 external_id → 绑定映射。
	// 该映射供本轮用户对齐与"缺失用户禁用"复用,消除逐用户
	// FindByProviderAndExternalID 的 N+1 查询。
	bindings, bindErr := h.extRepo.FindByProvider(ctx, h.cfg.Driver)
	if bindErr != nil {
		log.Warn("org_sync: list local bindings failed, will fall back per user",
			zap.Error(bindErr))
	}
	bindingMap := make(map[string]*models.ExternalIdentity, len(bindings))
	for _, b := range bindings {
		if b == nil || b.ExternalID == "" {
			continue
		}
		bindingMap[b.ExternalID] = b
	}

	seen, err := h.syncUsers(ctx, extUsers, groupMap, s, bindingMap, bindErr == nil)
	if err != nil {
		return result, fmt.Errorf("org_sync: sync users: %w", err)
	}

	// 3. 缺失用户对比:本地已绑定 external_id 但本轮源端未出现 → 禁用。
	// 可通过系统设置 ORG_SYNC_DISABLE_MISSING=false 关闭(数据量大时建议关闭,
	// 见 disableMissingUsers 注释);关闭后源端已删除的绑定用户将不会被自动禁用。
	if opts.DisableMissing {
		if err := h.disableMissingUsers(ctx, h.cfg.Driver, seen, s, bindings, bindErr); err != nil {
			log.Warn("org_sync: disable missing users failed", zap.Error(err))
		}
	}

	result.Created = s.created
	result.Updated = s.updated
	result.Disabled = s.disabled

	log.Info("org_sync: completed",
		zap.Int("users_total", len(extUsers)),
		zap.Int("created", s.created),
		zap.Int("updated", s.updated),
		zap.Int("disabled", s.disabled))

	return result, nil
}

// =============================================================================
// 同步逻辑:组对齐
// =============================================================================

// syncGroups 将外部组与本地 sc_groups 对齐。
//
// 返回 groupMap:组名(或 ExternalID)→ 本地 group ID,供后续用户组关系同步使用。
// 仅创建本地不存在的组;已存在的组不修改(组名不变)。
func (h *OrgSyncHandler) syncGroups(ctx context.Context, extGroups []ExternalGroup) (map[string]int64, *syncStats) {
	groupMap := make(map[string]int64) // name → localID, externalID → localID
	stats := &syncStats{}

	// 获取本地已有组。
	existing, err := h.groupRepo.FindAll(ctx)
	if err != nil {
		logger.Warn("org_sync: find existing groups failed", zap.Error(err))
	}
	existingMap := make(map[string]int64)
	for _, g := range existing {
		existingMap[g.Name] = g.ID
	}

	// 对齐:创建不存在的组。
	for _, eg := range extGroups {
		name := eg.Name
		if name == "" {
			name = eg.ExternalID
		}
		if name == "" {
			continue
		}

		if id, ok := existingMap[name]; ok {
			// 组已存在。
			groupMap[name] = id
			groupMap[eg.ExternalID] = id
		} else {
			// 创建新组。
			g := &models.Group{Name: name}
			if err := h.groupRepo.Create(ctx, g); err != nil {
				logger.Warn("org_sync: create group failed",
					zap.String("name", name), zap.Error(err))
				continue
			}
			groupMap[name] = g.ID
			groupMap[eg.ExternalID] = g.ID
			stats.groups++
		}
	}

	return groupMap, stats
}

// =============================================================================
// 同步逻辑:用户对齐
// =============================================================================

// syncUsers 将外部用户与本地 sc_users 对齐。
//
// 按 external_id 去重,保证幂等。对每个用户:
//   - 查找外部身份记录 (provider, external_id):优先用一次性全量映射 bindingMap,
//     未预取(bindingsPreloaded=false)时回退逐条 FindByProviderAndExternalID。
//   - 源端已删除:标记本地用户 status=0。
//   - 已有用户:更新 email/nickname + 同步组关系。
//   - 新用户:AutoCreateUser=true 则创建用户 + 外部身份 + 同步组关系。
//
// 批量化:预取本轮涉及用户的用户记录与组关系,组关系变更合并到 ops 中批量写入,
// 消除逐用户 FindByID / FindGroupIDsByUserID / AddUserToGroup / RemoveUserFromGroup。
//
// 返回本轮出现的 external_id 集合,供"缺失用户禁用"对比使用。
func (h *OrgSyncHandler) syncUsers(
	ctx context.Context,
	extUsers []ExternalUser,
	groupMap map[string]int64,
	stats *syncStats,
	bindingMap map[string]*models.ExternalIdentity,
	bindingsPreloaded bool,
) (map[string]bool, error) {
	provider := h.cfg.Driver
	seen := make(map[string]bool) // external_id 去重

	// 1. 收集本轮涉及的、已绑定用户的本地 userID(去重),用于批量预取。
	var preloadIDs []int64
	if bindingsPreloaded {
		idSeen := make(map[int64]struct{})
		for _, eu := range extUsers {
			if eu.ExternalID == "" {
				continue
			}
			if b := bindingMap[eu.ExternalID]; b != nil && b.UserID != 0 {
				if _, ok := idSeen[b.UserID]; !ok {
					idSeen[b.UserID] = struct{}{}
					preloadIDs = append(preloadIDs, b.UserID)
				}
			}
		}
	}

	// 2. 批量预取用户记录(消除逐用户 FindByID)。
	userMap := map[int64]*models.User{}
	if h.batchUserRepo != nil && len(preloadIDs) > 0 {
		if m, err := h.batchUserRepo.FindUsersByIDs(ctx, preloadIDs); err != nil {
			logger.Warn("org_sync: batch load users failed, falling back per user",
				zap.Int("count", len(preloadIDs)), zap.Error(err))
		} else {
			userMap = m
		}
	}

	// 3. 批量预取用户-组关系(消除逐用户 FindGroupIDsByUserID)。
	groupsMap := map[int64][]int64{}
	if h.batchGroupRepo != nil && len(preloadIDs) > 0 {
		if m, err := h.batchGroupRepo.FindGroupIDsByUserIDs(ctx, preloadIDs); err != nil {
			logger.Warn("org_sync: batch load user groups failed, falling back per user",
				zap.Int("count", len(preloadIDs)), zap.Error(err))
		} else {
			// 补齐空关系用户(批量查询不返回无组关系的 userID),
			// 使"已加载但为空"与"未加载"可区分,避免回退到逐用户查询。
			for _, id := range preloadIDs {
				if _, ok := m[id]; !ok {
					m[id] = nil
				}
			}
			groupsMap = m
		}
	}

	// 4. 组关系变更批量缓冲(仅注入批量组仓储时启用,否则逐条写入)。
	var ops *userGroupOps
	if h.batchGroupRepo != nil {
		ops = &userGroupOps{}
	}

	for _, eu := range extUsers {
		if eu.ExternalID == "" || seen[eu.ExternalID] {
			continue
		}
		seen[eu.ExternalID] = true

		// 查找已有外部身份记录:优先全量映射,未预取时回退逐条查询。
		var extID *models.ExternalIdentity
		if bindingsPreloaded {
			extID = bindingMap[eu.ExternalID]
		} else {
			var err error
			extID, err = h.extRepo.FindByProviderAndExternalID(ctx, provider, eu.ExternalID)
			if err != nil {
				logger.Warn("org_sync: find external identity failed",
					zap.String("external_id", eu.ExternalID),
					zap.Error(err))
			}
		}

		// 源端已删除 → 禁用本地用户。
		if eu.Deleted {
			if extID != nil {
				if err := h.userRepo.UpdateStatus(ctx, extID.UserID, 0); err != nil {
					logger.Warn("org_sync: disable user failed",
						zap.Int64("user_id", extID.UserID), zap.Error(err))
				} else {
					stats.disabled++
				}
			}
			continue
		}

		if extID != nil {
			// 已有用户:更新信息 + 同步组关系(使用批量预取的数据)。
			if h.updateExistingUser(ctx, extID.UserID, eu, userMap[extID.UserID]) {
				stats.updated++
			}
			currentIDs, currentLoaded := groupsMap[extID.UserID]
			h.syncUserGroups(ctx, extID.UserID, eu.Groups, groupMap, currentIDs, currentLoaded, ops)
		} else {
			// 新用户:检查是否自动创建。
			if !h.cfg.AutoCreateUser {
				logger.Info("org_sync: new user found, auto_create disabled",
					zap.String("username", eu.Username),
					zap.String("external_id", eu.ExternalID))
				continue
			}
			h.createNewUser(ctx, eu, provider, groupMap, stats, ops)
		}
	}

	// 5. 批量写入合并后的用户-组关系变更。
	h.flushUserGroupOps(ctx, ops)

	return seen, nil
}

// userGroupOps 累计一轮同步中的用户-组关系变更,供批量写入。
type userGroupOps struct {
	add    []UserGroupPair
	remove []UserGroupPair
}

// flushUserGroupOps 批量提交用户-组关系变更(add / remove 各一条语句)。
// ops 为 nil(未注入批量组仓储)时不做任何事——变更已在同步过程中逐条写入。
func (h *OrgSyncHandler) flushUserGroupOps(ctx context.Context, ops *userGroupOps) {
	if ops == nil || h.batchGroupRepo == nil {
		return
	}
	if len(ops.remove) > 0 {
		if err := h.batchGroupRepo.RemoveUserFromGroups(ctx, ops.remove); err != nil {
			logger.Warn("org_sync: batch remove user groups failed",
				zap.Int("count", len(ops.remove)), zap.Error(err))
		}
	}
	if len(ops.add) > 0 {
		if err := h.batchGroupRepo.AddUserToGroups(ctx, ops.add); err != nil {
			logger.Warn("org_sync: batch add user groups failed",
				zap.Int("count", len(ops.add)), zap.Error(err))
		}
	}
}

// disableMissingUsers 缺失用户对比:查询本地已绑定的全部 external_id,
// 对"本轮同步未出现"的绑定用户执行禁用(status=0,不删文件)。
//
// 行为与数据量说明:
//   - 实现为全量拉取本地绑定列表后与源端 seen 集合做差集,
//     数据量大(万级绑定)时会带来一次全表查询与 O(n) 内存对比。
//   - 可通过系统设置 ORG_SYNC_DISABLE_MISSING=false 关闭该行为
//     (关闭后源端已删除的绑定用户不会被自动禁用,需人工处理);
//     上层调用处默认启用。
func (h *OrgSyncHandler) disableMissingUsers(
	ctx context.Context,
	provider string,
	seen map[string]bool,
	stats *syncStats,
	preloaded []*models.ExternalIdentity,
	preloadErr error,
) error {
	// 复用本轮已拉取的绑定列表;若预取失败则回退自行查询(保持原行为)。
	bindings := preloaded
	if preloadErr != nil {
		var err error
		bindings, err = h.extRepo.FindByProvider(ctx, provider)
		if err != nil {
			return fmt.Errorf("org_sync: list local bindings: %w", err)
		}
	}
	disabled := 0
	for _, b := range bindings {
		if b == nil || seen[b.ExternalID] {
			continue
		}
		if err := h.userRepo.UpdateStatus(ctx, b.UserID, 0); err != nil {
			logger.Warn("org_sync: disable missing user failed",
				zap.Int64("user_id", b.UserID),
				zap.String("external_id", b.ExternalID),
				zap.Error(err))
			continue
		}
		disabled++
	}
	stats.disabled += disabled
	if disabled > 0 {
		logger.Info("org_sync: disabled users missing from source",
			zap.String("provider", provider), zap.Int("count", disabled))
	}
	return nil
}

// updateExistingUser 更新已有用户的 email/nickname,返回是否有变更。
// preloaded 为批量预取的用户记录;为 nil 时回退逐条 FindByID。
// 返回 bool 以便调用方统计 updated(与 service 版行为保持一致)。
func (h *OrgSyncHandler) updateExistingUser(ctx context.Context, userID int64, eu ExternalUser, preloaded *models.User) bool {
	user := preloaded
	if user == nil {
		var err error
		user, err = h.userRepo.FindByID(ctx, userID)
		if err != nil {
			logger.Warn("org_sync: find user failed",
				zap.Int64("user_id", userID), zap.Error(err))
			return false
		}
	}

	changed := false
	if eu.Email != "" && (user.Email == nil || *user.Email != eu.Email) {
		user.Email = &eu.Email
		changed = true
	}
	if eu.Nickname != "" && (user.Nickname == nil || *user.Nickname != eu.Nickname) {
		user.Nickname = &eu.Nickname
		changed = true
	}

	if changed {
		if err := h.userRepo.Update(ctx, user); err != nil {
			logger.Warn("org_sync: update user failed",
				zap.Int64("user_id", userID), zap.Error(err))
			return false
		}
	}
	return changed
}

// createNewUser 创建新用户 + 外部身份记录,并同步组关系。
// ops 非 nil 时,组关系变更缓冲到 ops 中批量写入。
func (h *OrgSyncHandler) createNewUser(
	ctx context.Context,
	eu ExternalUser,
	provider string,
	groupMap map[string]int64,
	stats *syncStats,
	ops *userGroupOps,
) {
	// 规范化为小写(去空白),与运行期建号保持一致,消除大小写变体导致的
	// 个人空间错位(P0-5)。重名检查同样走规范形态。
	normName := usernameutil.Normalize(eu.Username)
	if normName == "" {
		logger.Warn("org_sync: skip user with empty username", zap.String("external_id", eu.ExternalID))
		return
	}
	if existing, err := h.userRepo.FindByUsername(ctx, normName); err == nil && existing != nil {
		// 用户名已存在但未绑定外部身份,跳过(避免重复创建)。
		logger.Warn("org_sync: username already exists but not bound to external identity",
			zap.String("username", normName),
			zap.Int64("user_id", existing.ID))
		return
	}

	// 创建用户。DefaultRole 为空时回退 "user"(与 service 版一致,避免落库空角色)。
	role := h.cfg.DefaultRole
	if role == "" {
		role = "user"
	}
	user := &models.User{
		Username:   normName,
		Status:     1,
		Role:       role,
		QuotaBytes: h.cfg.DefaultQuota,
	}
	if eu.Email != "" {
		user.Email = &eu.Email
	}
	if eu.Nickname != "" {
		user.Nickname = &eu.Nickname
	}

	if err := h.userRepo.Create(ctx, user); err != nil {
		logger.Warn("org_sync: create user failed",
			zap.String("username", eu.Username), zap.Error(err))
		return
	}

	// 创建外部身份记录。
	ext := &models.ExternalIdentity{
		UserID:     user.ID,
		Provider:   provider,
		ExternalID: eu.ExternalID,
	}
	if err := h.extRepo.Create(ctx, ext); err != nil {
		logger.Warn("org_sync: create external identity failed",
			zap.String("username", eu.Username), zap.Error(err))
	}

	// 同步组关系。新用户当前无任何组关系(currentIDs=nil,已加载)。
	h.syncUserGroups(ctx, user.ID, eu.Groups, groupMap, nil, true, ops)

	// 用户创建后副作用(个人空间等)
	if h.onUserCreated != nil {
		h.onUserCreated(ctx, eu.Username, user.ID)
	}

	stats.created++
}

// =============================================================================
// 同步逻辑:用户-组关系
// =============================================================================

// syncUserGroups 将用户的组关系与外部系统对齐。
//
// 比较当前组集合与目标组集合,移除不在目标中的组、添加新组。
//   - currentLoaded=true 时使用批量预取的 currentIDs,不再逐用户查询;
//   - ops 非 nil 时将变更缓冲到 ops 中批量写入,否则逐条写入。
func (h *OrgSyncHandler) syncUserGroups(
	ctx context.Context,
	userID int64,
	groupNames []string,
	groupMap map[string]int64,
	currentIDs []int64,
	currentLoaded bool,
	ops *userGroupOps,
) {
	// 获取用户当前组(未预取时回退逐条查询)。
	if !currentLoaded {
		ids, err := h.groupRepo.FindGroupIDsByUserID(ctx, userID)
		if err != nil {
			logger.Warn("org_sync: find user groups failed",
				zap.Int64("user_id", userID), zap.Error(err))
			return
		}
		currentIDs = ids
	}
	currentSet := make(map[int64]bool)
	for _, id := range currentIDs {
		currentSet[id] = true
	}

	// 计算目标组集合。
	targetSet := make(map[int64]bool)
	for _, name := range groupNames {
		if id, ok := groupMap[name]; ok {
			targetSet[id] = true
		}
	}

	// 移除不在目标中的组。
	for id := range currentSet {
		if targetSet[id] {
			continue
		}
		if ops != nil {
			ops.remove = append(ops.remove, UserGroupPair{UserID: userID, GroupID: id})
			continue
		}
		if err := h.groupRepo.RemoveUserFromGroup(ctx, userID, id); err != nil {
			logger.Warn("org_sync: remove user from group failed",
				zap.Int64("user_id", userID), zap.Int64("group_id", id), zap.Error(err))
		}
	}

	// 添加新组。
	for id := range targetSet {
		if currentSet[id] {
			continue
		}
		if ops != nil {
			ops.add = append(ops.add, UserGroupPair{UserID: userID, GroupID: id})
			continue
		}
		if err := h.groupRepo.AddUserToGroup(ctx, userID, id); err != nil {
			logger.Warn("org_sync: add user to group failed",
				zap.Int64("user_id", userID), zap.Int64("group_id", id), zap.Error(err))
		}
	}
}

// =============================================================================
// Driver 实现:API(JSON HTTP)
// =============================================================================

// apiDriver 从自定义 HTTP 接口拉取 JSON 格式的用户与组列表。
type apiDriver struct {
	usersURL  string
	groupsURL string
	token     string
	client    *http.Client
}

func newAPIDriver(cfg config.APIConfig) *apiDriver {
	return &apiDriver{
		usersURL:  cfg.UsersURL,
		groupsURL: cfg.GroupsURL,
		token:     cfg.BearerToken,
		client:    &http.Client{Timeout: 30 * time.Second},
	}
}

func (d *apiDriver) PullGroups(ctx context.Context) ([]ExternalGroup, error) {
	if d.groupsURL == "" {
		return nil, fmt.Errorf("org_sync api: groups_url not configured")
	}
	var groups []ExternalGroup
	if err := d.fetchJSON(ctx, d.groupsURL, &groups); err != nil {
		return nil, fmt.Errorf("api pull groups: %w", err)
	}
	return groups, nil
}

func (d *apiDriver) PullUsers(ctx context.Context) ([]ExternalUser, error) {
	if d.usersURL == "" {
		return nil, fmt.Errorf("org_sync api: users_url not configured")
	}
	var users []ExternalUser
	if err := d.fetchJSON(ctx, d.usersURL, &users); err != nil {
		return nil, fmt.Errorf("api pull users: %w", err)
	}
	return users, nil
}

// fetchJSON 从指定 URL 拉取 JSON 并反序列化到 out。
func (d *apiDriver) fetchJSON(ctx context.Context, url string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return fmt.Errorf("create request: %w", err)
	}
	if d.token != "" {
		req.Header.Set("Authorization", "Bearer "+d.token)
	}
	req.Header.Set("Accept", "application/json")

	resp, err := d.client.Do(req)
	if err != nil {
		return fmt.Errorf("http request: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("http status %d", resp.StatusCode)
	}

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return fmt.Errorf("read body: %w", err)
	}
	if err := json.Unmarshal(body, out); err != nil {
		return fmt.Errorf("unmarshal json: %w", err)
	}
	return nil
}

// =============================================================================
// Driver 实现:SCIM 2.0
// =============================================================================

// scimResources 是 SCIM 查询响应的通用包装。
// SCIM 2.0 列表端点返回:{"Resources": [...], "totalResults": N, ...}
type scimResources[T any] struct {
	Resources    []T `json:"Resources"`
	TotalResults int `json:"totalResults"`
}

// scimGroup 是 SCIM Group 资源的最小映射。
type scimGroup struct {
	ID          string `json:"id"`
	DisplayName string `json:"displayName"`
}

// scimUser 是 SCIM User 资源的最小映射。
type scimUser struct {
	ID       string `json:"id"`
	UserName string `json:"userName"`
	Emails   []struct {
		Value string `json:"value"`
	} `json:"emails"`
	DisplayName string `json:"displayName"`
	Active      bool   `json:"active"`
	Groups      []struct {
		Value string `json:"value"` // 组 ID
		Ref   string `json:"$ref"`
	} `json:"groups"`
}

// scimDriver 从 SCIM 2.0 端点拉取用户与组。
type scimDriver struct {
	endpoint string
	token    string
	client   *http.Client
}

func newSCIMDriver(cfg config.SCIMConfig) *scimDriver {
	return &scimDriver{
		endpoint: cfg.Endpoint,
		token:    cfg.BearerToken,
		client:   &http.Client{Timeout: 30 * time.Second},
	}
}

func (d *scimDriver) PullGroups(ctx context.Context) ([]ExternalGroup, error) {
	if d.endpoint == "" {
		return nil, fmt.Errorf("org_sync scim: endpoint not configured")
	}

	url := d.endpoint + "/Groups"
	var resp scimResources[scimGroup]
	if err := d.fetchSCIM(ctx, url, &resp); err != nil {
		return nil, fmt.Errorf("scim pull groups: %w", err)
	}

	groups := make([]ExternalGroup, 0, len(resp.Resources))
	for _, g := range resp.Resources {
		groups = append(groups, ExternalGroup{
			ExternalID: g.ID,
			Name:       g.DisplayName,
		})
	}
	return groups, nil
}

func (d *scimDriver) PullUsers(ctx context.Context) ([]ExternalUser, error) {
	if d.endpoint == "" {
		return nil, fmt.Errorf("org_sync scim: endpoint not configured")
	}

	url := d.endpoint + "/Users"
	var resp scimResources[scimUser]
	if err := d.fetchSCIM(ctx, url, &resp); err != nil {
		return nil, fmt.Errorf("scim pull users: %w", err)
	}

	// 需要先拉取组列表,构建 groupID → groupName 映射。
	groupMap := make(map[string]string)
	groupsURL := d.endpoint + "/Groups"
	var groupResp scimResources[scimGroup]
	if err := d.fetchSCIM(ctx, groupsURL, &groupResp); err != nil {
		logger.Warn("org_sync scim: pull groups for user mapping failed", zap.Error(err))
	} else {
		for _, g := range groupResp.Resources {
			groupMap[g.ID] = g.DisplayName
		}
	}

	users := make([]ExternalUser, 0, len(resp.Resources))
	for _, u := range resp.Resources {
		// 提取首个邮箱。
		var email string
		if len(u.Emails) > 0 {
			email = u.Emails[0].Value
		}

		// 提取组名列表。
		var groupNames []string
		for _, g := range u.Groups {
			if name, ok := groupMap[g.Value]; ok {
				groupNames = append(groupNames, name)
			} else {
				// 无法映射则用 ID。
				groupNames = append(groupNames, g.Value)
			}
		}

		users = append(users, ExternalUser{
			ExternalID: u.ID,
			Username:   u.UserName,
			Email:      email,
			Nickname:   u.DisplayName,
			Groups:     groupNames,
			Deleted:    !u.Active, // SCIM active=false 视为已删除
		})
	}
	return users, nil
}

// fetchSCIM 从 SCIM 端点拉取 JSON 并反序列化到 out。
func (d *scimDriver) fetchSCIM(ctx context.Context, url string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return fmt.Errorf("create request: %w", err)
	}
	if d.token != "" {
		req.Header.Set("Authorization", "Bearer "+d.token)
	}
	req.Header.Set("Accept", "application/scim+json")

	resp, err := d.client.Do(req)
	if err != nil {
		return fmt.Errorf("http request: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("http status %d", resp.StatusCode)
	}

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return fmt.Errorf("read body: %w", err)
	}
	if err := json.Unmarshal(body, out); err != nil {
		return fmt.Errorf("unmarshal json: %w", err)
	}
	return nil
}

// =============================================================================
// Driver 实现:LDAP/AD
// =============================================================================

// ldapDriver 从 LDAP/Active Directory 拉取用户与组。
//
// 连接流程:
//  1. 连接 LDAP 服务器(TCP 或 TLS)
//  2. 简单绑定(Bind DN + Password)
//  3. 搜索组(Search base_dn + group_filter)
//  4. 搜索用户(Search base_dn + user_filter,含组成员关系)
//  5. 解绑并关闭连接
//
// 属性映射通过 UserAttrMap 配置:
//   - uid → username(默认 "uid")
//   - mail → email(默认 "mail")
//   - cn → nickname(默认 "cn")
//
// 组名取 GroupAttr(默认 "cn"),组成员关系取 MemberAttr(默认 "memberOf")。
type ldapDriver struct {
	cfg config.LDAPConfig
}

func newLDAPDriver(cfg config.LDAPConfig) (OrgSyncDriver, error) {
	if cfg.URL == "" {
		return nil, fmt.Errorf("org_sync ldap: url not configured")
	}
	if cfg.BaseDN == "" {
		return nil, fmt.Errorf("org_sync ldap: base_dn not configured")
	}
	if cfg.BindDN == "" {
		return nil, fmt.Errorf("org_sync ldap: bind_dn not configured")
	}
	return &ldapDriver{cfg: cfg}, nil
}

// getAttr 从 LDAP 条目中获取指定属性的首个值。
func (d *ldapDriver) getAttr(entry LDAPEntry, attr string) string {
	if attr == "" {
		return ""
	}
	for _, a := range entry.Attributes {
		if strings.EqualFold(a.Name, attr) {
			if len(a.Values) > 0 {
				return a.Values[0]
			}
		}
	}
	return ""
}

// getAttrMulti 从 LDAP 条目中获取指定属性的全部值。
func (d *ldapDriver) getAttrMulti(entry LDAPEntry, attr string) []string {
	if attr == "" {
		return nil
	}
	for _, a := range entry.Attributes {
		if strings.EqualFold(a.Name, attr) {
			return a.Values
		}
	}
	return nil
}

// attrOrDefault 从 UserAttrMap 取映射,回退到默认值。
func (d *ldapDriver) attrOrDefault(key, def string) string {
	if v, ok := d.cfg.UserAttrMap[key]; ok && v != "" {
		return v
	}
	return def
}

// PullGroups 从 LDAP 搜索组列表。
func (d *ldapDriver) PullGroups(ctx context.Context) ([]ExternalGroup, error) {
	client, err := d.connect()
	if err != nil {
		return nil, err
	}
	defer client.Close()

	groupFilter := d.cfg.GroupFilter
	if groupFilter == "" {
		groupFilter = "(objectClass=group)"
	}
	groupAttr := d.cfg.GroupAttr
	if groupAttr == "" {
		groupAttr = "cn"
	}

	entries, err := client.Search(d.cfg.BaseDN, groupFilter, scopeSubtree, []string{groupAttr, "dn"}, 0)
	if err != nil {
		return nil, fmt.Errorf("ldap pull groups: %w", err)
	}

	groups := make([]ExternalGroup, 0, len(entries))
	for _, entry := range entries {
		name := d.getAttr(entry, groupAttr)
		externalID := entry.DN // 用 DN 作为外部唯一 ID
		if externalID == "" {
			externalID = name
		}
		if name == "" {
			name = externalID
		}
		groups = append(groups, ExternalGroup{
			ExternalID: externalID,
			Name:       name,
		})
	}

	return groups, nil
}

// PullUsers 从 LDAP 搜索用户列表(含组成员关系)。
//
// 说明:LDAP 目录服务不提供"删除标记",被拉取到的条目即当前全量有效用户。
// 源端已删除(目录中已移除)的用户不会出现在本轮结果里,也不会带 Deleted 标记,
// 因此本驱动从不产生删除标记;"本轮未出现但本地已绑定 → 禁用"由
// OrgSyncHandler.disableMissingUsers 在同步完成后统一对比实现
// (可用系统设置 ORG_SYNC_DISABLE_MISSING=false 关闭)。
func (d *ldapDriver) PullUsers(ctx context.Context) ([]ExternalUser, error) {
	client, err := d.connect()
	if err != nil {
		return nil, err
	}
	defer client.Close()

	userFilter := d.cfg.UserFilter
	if userFilter == "" {
		userFilter = "(objectClass=person)"
	}

	// 属性映射
	uidAttr := d.attrOrDefault("uid", "uid")
	mailAttr := d.attrOrDefault("mail", "mail")
	nickAttr := d.attrOrDefault("nickname", "cn")
	memberAttr := d.cfg.MemberAttr
	if memberAttr == "" {
		memberAttr = "memberOf"
	}

	attrs := []string{uidAttr, mailAttr, nickAttr, memberAttr, "dn"}
	entries, err := client.Search(d.cfg.BaseDN, userFilter, scopeSubtree, attrs, 0)
	if err != nil {
		return nil, fmt.Errorf("ldap pull users: %w", err)
	}

	// 先拉取组列表,构建 DN → groupName 映射
	groupMap := make(map[string]string)
	groupFilter := d.cfg.GroupFilter
	if groupFilter == "" {
		groupFilter = "(objectClass=group)"
	}
	groupAttrName := d.cfg.GroupAttr
	if groupAttrName == "" {
		groupAttrName = "cn"
	}
	groupEntries, err := client.Search(d.cfg.BaseDN, groupFilter, scopeSubtree, []string{groupAttrName, "dn"}, 0)
	if err == nil {
		for _, ge := range groupEntries {
			name := d.getAttr(ge, groupAttrName)
			if name != "" {
				groupMap[ge.DN] = name
			}
		}
	}

	users := make([]ExternalUser, 0, len(entries))
	for _, entry := range entries {
		username := d.getAttr(entry, uidAttr)
		if username == "" {
			continue // 跳过无用户名的条目
		}

		externalID := entry.DN
		if externalID == "" {
			externalID = username
		}

		// 解析组成员关系
		var groupNames []string
		memberDNs := d.getAttrMulti(entry, memberAttr)
		for _, dn := range memberDNs {
			if name, ok := groupMap[dn]; ok {
				groupNames = append(groupNames, name)
			} else {
				// 无法映射则用 DN 的 CN 部分作为组名
				groupNames = append(groupNames, extractCN(dn))
			}
		}

		users = append(users, ExternalUser{
			ExternalID: externalID,
			Username:   username,
			Email:      d.getAttr(entry, mailAttr),
			Nickname:   d.getAttr(entry, nickAttr),
			Groups:     groupNames,
			Deleted:    false, // LDAP 不直接标记删除,由 SCIM/管理端处理
		})
	}

	return users, nil
}

// connect 建立到 LDAP 服务器的连接并完成绑定。
func (d *ldapDriver) connect() (*ldapClient, error) {
	// 从 URL 中提取 host:port
	url := d.cfg.URL
	host := url
	useTLS := false

	if strings.HasPrefix(url, "ldaps://") {
		host = strings.TrimPrefix(url, "ldaps://")
		useTLS = true
	} else if strings.HasPrefix(url, "ldap://") {
		host = strings.TrimPrefix(url, "ldap://")
		if d.cfg.TLS {
			useTLS = true
		}
	} else {
		// 无协议前缀,根据 TLS 配置决定
		host = url
		if d.cfg.TLS {
			useTLS = true
		}
	}

	client, err := ldapConnect(host, useTLS, 10*time.Second)
	if err != nil {
		return nil, err
	}

	if err := client.Bind(d.cfg.BindDN, d.cfg.BindPassword); err != nil {
		client.Close()
		return nil, fmt.Errorf("ldap bind: %w", err)
	}

	return client, nil
}

// extractCN 从 LDAP DN 中提取 CN 值。
// 例如 "CN=developers,OU=groups,DC=example,DC=com" → "developers"
func extractCN(dn string) string {
	parts := strings.SplitN(dn, ",", 2)
	if len(parts) > 0 {
		kv := strings.SplitN(parts[0], "=", 2)
		if len(kv) == 2 && strings.EqualFold(kv[0], "CN") {
			return kv[1]
		}
	}
	return dn
}
