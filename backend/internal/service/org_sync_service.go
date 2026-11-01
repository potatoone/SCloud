// Package service 的组织架构同步服务。
//
// org_sync_service.go 实现:
//   - 手动触发组织同步(POST /admin/org-sync/run,goroutine 异步执行)
//   - 同步状态查询(GET /admin/org-sync/status,读 Redis)
//   - 同步配置查询/更新(GET/PATCH /admin/org-sync/config)
//
// 设计原则:
//   - 默认不启用,需在配置中设置 org_sync.enabled=true。
//   - 手动触发在 goroutine 中执行,通过 Redis running flag 防重入。
//   - 同步核心逻辑(PullGroups/PullUsers → 组/用户对齐)统一由
//     taskdefs.OrgSyncHandler.SyncRun 引擎承担,本文件只负责触发、
//     锁与结果上报;定时同步(asynq org_sync_task)走同一引擎。
package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync/atomic"
	"time"

	"go.uber.org/zap"

	"scloud/internal/cache"
	"scloud/internal/config"
	"scloud/internal/http/response"
	"scloud/internal/pkg/logger"
	taskdefs "scloud/internal/tasks/tasks"
)

// ============================================================================
// Redis key 常量
// ============================================================================

// orgSync 的 Redis key 统一由 cache/keys.go 定义,此处保留别名以减少调用点改动。
const (
	orgSyncRunningKey = cache.KeyOrgSyncRunning // running flag(SetNX, TTL 1h)
	orgSyncResultKey  = cache.KeyOrgSyncResult  // 上次同步结果(JSON)
)

// runningFlagTTL 同步运行标志的 TTL(防止 goroutine 崩溃后永久锁定)。
const runningFlagTTL = 1 * time.Hour

// ============================================================================
// 状态结构
// ============================================================================

// orgSyncResult 存储在 Redis 中的同步结果。
type orgSyncResult struct {
	LastSyncAt string `json:"last_sync_at"`
	Changes    int    `json:"changes"`
	Errors     int    `json:"errors"`
	Running    bool   `json:"running"`
	Message    string `json:"message"`
}

// ============================================================================
// OrgSyncConfig 响应(敏感字段已脱敏)
// ============================================================================

// OrgSyncConfigDTO 组织同步配置响应(敏感字段脱敏)。
type OrgSyncConfigDTO struct {
	Enabled         bool           `json:"enabled"`
	Driver          string         `json:"driver"`
	Interval        string         `json:"interval"`
	LDAP            OrgSyncLDAPDTO `json:"ldap"`
	SCIM            OrgSyncSCIMDTO `json:"scim"`
	API             OrgSyncAPIDTO  `json:"api"`
	DefaultDeptPath string         `json:"defaultDeptPath"`
	AutoCreateUser  bool           `json:"autoCreateUser"`
	DefaultRole     string         `json:"defaultRole"`
	DefaultQuota    int64          `json:"defaultQuota"`
}

// OrgSyncLDAPDTO LDAP 配置(密码脱敏)。
type OrgSyncLDAPDTO struct {
	URL         string            `json:"url"`
	BindDN      string            `json:"bindDN"`
	HasPassword bool              `json:"hasPassword"`
	BaseDN      string            `json:"baseDN"`
	UserFilter  string            `json:"userFilter"`
	GroupFilter string            `json:"groupFilter"`
	UserAttrMap map[string]string `json:"userAttrMap"`
	GroupAttr   string            `json:"groupAttr"`
	MemberAttr  string            `json:"memberAttr"`
	TLS         bool              `json:"tls"`
}

// OrgSyncSCIMDTO SCIM 配置(token 脱敏)。
type OrgSyncSCIMDTO struct {
	Endpoint string `json:"endpoint"`
	HasToken bool   `json:"hasToken"`
}

// OrgSyncAPIDTO API 配置(token 脱敏)。
type OrgSyncAPIDTO struct {
	UsersURL  string `json:"usersURL"`
	GroupsURL string `json:"groupsURL"`
	HasToken  bool   `json:"hasToken"`
}

// ============================================================================
// OrgSyncService
// ============================================================================

// OrgSyncEngine 组织同步引擎接口(taskdefs.OrgSyncHandler 实现)。
// 手动触发与定时任务共用同一套同步逻辑,消除此前的两套重复实现。
type OrgSyncEngine interface {
	SyncRun(ctx context.Context, opts taskdefs.SyncRunOptions) (taskdefs.SyncRunResult, error)
}

// OrgSyncService 组织架构同步服务。
type OrgSyncService struct {
	cfg     *config.Config
	redis   *cache.Redis
	engine  OrgSyncEngine
	running atomic.Bool
}

// NewOrgSyncService 创建组织同步服务实例。
//
// 参数:
//   - cfg: 全局配置(使用 OrgSync 部分)
//   - redis: Redis 客户端(用于 running flag 与同步结果存储)
//   - engine: 同步引擎(tasks.OrgSyncHandler);未启用组织同步或驱动初始化
//     失败时可为 nil,此时手动触发会报告"引擎不可用"
func NewOrgSyncService(
	cfg *config.Config,
	redis *cache.Redis,
	engine OrgSyncEngine,
) *OrgSyncService {
	return &OrgSyncService{
		cfg:    cfg,
		redis:  redis,
		engine: engine,
	}
}

// ============================================================================
// 手动触发同步
// ============================================================================

// RunSync 手动触发一次组织同步(异步执行)。
//
// 流程:
//  1. 检查是否已在运行(本地 atomic + Redis SetNX)。
//  2. 设置 running flag(Redis,TTL 1h)。
//  3. 启动 goroutine 执行同步逻辑。
//  4. goroutine 完成后更新 Redis 中的同步结果并清除 running flag。
func (s *OrgSyncService) RunSync(ctx context.Context) error {
	// 本地原子检查
	if s.running.Load() {
		return response.NewApiError(response.ErrCodeOrgSyncRunning, "组织同步进行中,请勿重复触发")
	}

	// Redis SetNX 检查(跨进程防重入)
	set, err := s.redis.SetNX(ctx, orgSyncRunningKey, "1", runningFlagTTL)
	if err != nil {
		return fmt.Errorf("org_sync: set running flag failed: %w", err)
	}
	if !set {
		return response.NewApiError(response.ErrCodeOrgSyncRunning, "组织同步进行中,请勿重复触发")
	}

	s.running.Store(true)

	// 使用 background context,避免 HTTP 请求结束后 goroutine 被取消
	go s.doSync()

	return nil
}

// doSync 执行实际的同步逻辑(goroutine 中调用)。
//
// 同步核心复用 taskdefs.OrgSyncHandler.SyncRun 引擎(与定时任务同一实现),
// 本方法只负责:启用检查 → 引擎调用 → Redis 结果上报 → 清除 running flag。
func (s *OrgSyncService) doSync() {
	ctx := context.Background()
	result := &orgSyncResult{
		LastSyncAt: time.Now().Format(time.RFC3339),
		Running:    true,
	}

	defer func() {
		s.running.Store(false)
		_, _ = s.redis.Del(ctx, orgSyncRunningKey)
		result.Running = false
		s.saveResult(ctx, result)
	}()

	// 检查是否启用
	if !s.cfg.OrgSync.Enabled {
		result.Message = "组织同步未启用"
		s.saveResult(ctx, result)
		return
	}

	// 引擎未注入(未启用或驱动初始化失败导致 handler 未创建)时直接报告失败。
	if s.engine == nil {
		result.Errors++
		result.Message = "组织同步引擎不可用(驱动初始化失败?)"
		logger.Error("org_sync: engine not available")
		return
	}

	// 复用定时任务同一套同步引擎,消除此前与 org_sync_task.go 并存的两套实现。
	// 手动触发保持既有语义:不执行"缺失用户禁用"(DisableMissing=false),
	// 与定时任务的 ORG_SYNC_DISABLE_MISSING(默认 true)策略区分。
	st, err := s.engine.SyncRun(ctx, taskdefs.SyncRunOptions{DisableMissing: false})
	if err != nil {
		result.Errors++
		result.Message = fmt.Sprintf("同步失败: %v", err)
		logger.Error("org_sync: sync failed", zap.Error(err))
		return
	}
	result.Changes = st.Groups + st.Created + st.Updated + st.Disabled
	result.Message = "同步完成"
}

// ============================================================================
// 状态查询
// ============================================================================

// GetStatus 查询上次同步结果(读 Redis)。
func (s *OrgSyncService) GetStatus(ctx context.Context) (*response.OrgSyncStatusDTO, error) {
	val, err := s.redis.Get(ctx, orgSyncResultKey)
	if err != nil && !errors.Is(err, cache.ErrNil) {
		return nil, fmt.Errorf("org_sync: read status from redis failed: %w", err)
	}

	dto := &response.OrgSyncStatusDTO{}

	// 检查 running flag
	running, _ := s.redis.Get(ctx, orgSyncRunningKey)
	dto.Running = running != "" || s.running.Load()

	if errors.Is(err, cache.ErrNil) || val == "" {
		return dto, nil
	}

	var result orgSyncResult
	if err := json.Unmarshal([]byte(val), &result); err != nil {
		return dto, nil
	}
	dto.LastSyncAt = result.LastSyncAt
	dto.Changes = result.Changes
	dto.Errors = result.Errors
	dto.Message = result.Message
	return dto, nil
}

// ============================================================================
// 配置查询/更新
// ============================================================================

// GetConfig 返回组织同步配置(敏感字段脱敏)。
func (s *OrgSyncService) GetConfig() OrgSyncConfigDTO {
	c := s.cfg.OrgSync
	dto := OrgSyncConfigDTO{
		Enabled:         c.Enabled,
		Driver:          c.Driver,
		Interval:        c.Interval,
		DefaultDeptPath: c.DefaultDeptPath,
		AutoCreateUser:  c.AutoCreateUser,
		DefaultRole:     c.DefaultRole,
		DefaultQuota:    c.DefaultQuota,
		LDAP: OrgSyncLDAPDTO{
			URL:         c.LDAP.URL,
			BindDN:      c.LDAP.BindDN,
			HasPassword: c.LDAP.BindPassword != "",
			BaseDN:      c.LDAP.BaseDN,
			UserFilter:  c.LDAP.UserFilter,
			GroupFilter: c.LDAP.GroupFilter,
			UserAttrMap: c.LDAP.UserAttrMap,
			GroupAttr:   c.LDAP.GroupAttr,
			MemberAttr:  c.LDAP.MemberAttr,
			TLS:         c.LDAP.TLS,
		},
		SCIM: OrgSyncSCIMDTO{
			Endpoint: c.SCIM.Endpoint,
			HasToken: c.SCIM.BearerToken != "",
		},
		API: OrgSyncAPIDTO{
			UsersURL:  c.API.UsersURL,
			GroupsURL: c.API.GroupsURL,
			HasToken:  c.API.BearerToken != "",
		},
	}
	return dto
}

// UpdateConfig 更新组织同步配置(仅内存,不持久化到配置文件)。
//
// 可更新字段: enabled, driver, interval, auto_create_user, default_role,
// default_quota, default_dept_path。
// 凭证类字段(LDAP password / SCIM token / API token)不支持通过 API 更新,
// 只能通过环境变量配置后重启生效。
func (s *OrgSyncService) UpdateConfig(
	driver, interval, defaultRole, defaultDeptPath string,
	enabled, autoCreateUser *bool,
	defaultQuota *int64,
) {
	if enabled != nil {
		s.cfg.OrgSync.Enabled = *enabled
	}
	if driver != "" {
		s.cfg.OrgSync.Driver = driver
	}
	if interval != "" {
		s.cfg.OrgSync.Interval = interval
	}
	if autoCreateUser != nil {
		s.cfg.OrgSync.AutoCreateUser = *autoCreateUser
	}
	if defaultRole != "" {
		s.cfg.OrgSync.DefaultRole = defaultRole
	}
	if defaultDeptPath != "" {
		s.cfg.OrgSync.DefaultDeptPath = defaultDeptPath
	}
	if defaultQuota != nil {
		s.cfg.OrgSync.DefaultQuota = *defaultQuota
	}

	logger.Info("org_sync: config updated",
		zap.String("driver", s.cfg.OrgSync.Driver),
		zap.String("interval", s.cfg.OrgSync.Interval),
		zap.Bool("enabled", s.cfg.OrgSync.Enabled))
}

// ============================================================================
// 内部方法
// ============================================================================

// saveResult 将同步结果写入 Redis。
func (s *OrgSyncService) saveResult(ctx context.Context, result *orgSyncResult) {
	data, err := json.Marshal(result)
	if err != nil {
		logger.Warn("org_sync: marshal result failed", zap.Error(err))
		return
	}
	if err := s.redis.Set(ctx, orgSyncResultKey, string(data), 0); err != nil {
		logger.Warn("org_sync: save result to redis failed", zap.Error(err))
	}
}
