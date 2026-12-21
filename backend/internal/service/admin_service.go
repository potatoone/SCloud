// Package service 的管理后台服务。
//
// admin_service.go 实现:
//   - 用户管理(列表/状态/配额/角色)
//   - 组管理(列表/创建/删除/成员增删)
//   - 存储后端管理(列表/新增/修改/删除,含敏感字段 AES-GCM 加密)
//
// 设计原则:
//   - 跨模块调用只走接口(repository.StorageBackendRepository 等)。
//   - 存储后端敏感字段(accessKey/secretKey/password)使用 storage.EncryptValue 加密后存库。
//   - 创建/修改存储后端后不自动热注册到 storage.Manager(核心基础设施类需重启生效)。
package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"go.uber.org/zap"
	"gorm.io/datatypes"
	"gorm.io/gorm"

	"scloud/internal/cache"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/logger"
	usernameutil "scloud/internal/pkg/username"
	"scloud/internal/repository"
	"scloud/internal/storage"
)

// ============================================================================
// AdminService
// ============================================================================

// NodeStorageStatChecker 提供节点/角色统计能力,供删除存储后端与
// 最后管理员保护等一致性检查使用。由 DI 层(main.go)基于 DB 实现注入。
type NodeStorageStatChecker interface {
	// CountNodesByStorageID 统计引用指定存储后端的存活节点数(不含软删除)。
	CountNodesByStorageID(ctx context.Context, storageID string) (int64, error)
	// CountAdminUsers 统计 admin 角色的用户数。
	CountAdminUsers(ctx context.Context) (int64, error)
}

// AdminService 管理后台服务,聚合用户/组/存储后端管理操作。
// UserPermInvalidator 抽象"吊销有效权限缓存"的能力:按用户整体 / 按路径子树两种口径。
//
// 由 PermissionService 实现。这里只声明方法而不是持有 *PermissionService:
// 组成员变更与 ACL 写入后的缓存失效必须走同一套逻辑(同一 key 构造、同一失效范围),
// 若在 AdminService 里另写一份,两处必然会随迭代漂移——本项目此前就出现过
// "注释写失效、实现未失效"的同类问题。窄接口同时让 AdminService 可单测。
type UserPermInvalidator interface {
	// InvalidateUserPerms 清除该用户的全部有效权限缓存与"用户-组"归属缓存。
	InvalidateUserPerms(ctx context.Context, userID int64)
	// InvalidateCacheByPath 失效该路径及其子树的权限缓存,并向索引进程广播脏子树标记
	// (索引文档的 userIds/groupIds 依赖 ACL,必须按新授权重建)。
	InvalidateCacheByPath(ctx context.Context, path string)
}

// AdminService 管理后台服务。
type AdminService struct {
	userRepo         repository.UserRepository
	groupRepo        repository.GroupRepository
	teamSpaceRepo    repository.TeamSpaceRepository
	teamSpaceDir     TeamSpaceDirectory      // 空间根目录 + 成员 ACL 落地(窄接口,便于单测)
	spaceRemover     TeamSpaceContentRemover // 删空间时清理其根目录子树(nil 时跳过)
	storageRepo      repository.StorageBackendRepository
	masterKey        string                           // AES-GCM 主密钥(用于加/解密存储后端凭证)
	sessionRepo      repository.SessionRepository     // 禁用用户时吊销其全部会话(nil 时跳过)
	redis            *cache.Redis                     // 会话吊销时删除 Redis 会话 key(nil 时跳过)
	statChecker      NodeStorageStatChecker           // 存储后端引用/管理员数量检查(nil 时跳过)
	permInvalid      UserPermInvalidator              // 组成员变更后吊销权限缓存(nil 时跳过)
	userSvc          *UserService                     // 创建用户时联动创建个人空间(nil 时跳过)
	defaultUserQuota int64                            // 新建用户的默认存储配额(字节),0 = 不限
	secLogRepo       repository.SecurityLogRepository // 高危管理操作的审计入库(nil 时跳过)
}

// NewAdminService 创建管理后台服务实例。
//
// 参数:
//   - userRepo: 用户仓储
//   - groupRepo: 组仓储
//   - storageRepo: 存储后端仓储
//   - masterKey: AES-GCM 主密钥(从环境变量读取,用于加/解密存储后端凭证)
//   - sessionRepo: 会话仓储(禁用用户时吊销其全部会话;可为 nil)
//   - redis: Redis 客户端(吊销会话用;可为 nil)
//   - statChecker: 存储/角色统计检查(可为 nil,跳过一致性检查)
//   - permInvalid: 权限缓存吊销器(组成员变更用;可为 nil,此时靠 TTL 兜底)
//   - userSvc: 创建用户时联动创建个人空间(nil 时跳过,仅创建账号记录)
//   - defaultUserQuota: 新建用户的默认存储配额(字节),0 = 不限
func NewAdminService(
	userRepo repository.UserRepository,
	groupRepo repository.GroupRepository,
	teamSpaceRepo repository.TeamSpaceRepository,
	teamSpaceDir TeamSpaceDirectory,
	spaceRemover TeamSpaceContentRemover,
	storageRepo repository.StorageBackendRepository,
	masterKey string,
	sessionRepo repository.SessionRepository,
	redis *cache.Redis,
	statChecker NodeStorageStatChecker,
	permInvalid UserPermInvalidator,
	userSvc *UserService,
	defaultUserQuota int64,
	secLogRepo repository.SecurityLogRepository,
) *AdminService {
	return &AdminService{
		userRepo:         userRepo,
		groupRepo:        groupRepo,
		teamSpaceRepo:    teamSpaceRepo,
		teamSpaceDir:     teamSpaceDir,
		spaceRemover:     spaceRemover,
		storageRepo:      storageRepo,
		masterKey:        masterKey,
		sessionRepo:      sessionRepo,
		redis:            redis,
		statChecker:      statChecker,
		permInvalid:      permInvalid,
		userSvc:          userSvc,
		defaultUserQuota: defaultUserQuota,
		secLogRepo:       secLogRepo,
	}
}

// ============================================================================
// 用户管理
// ============================================================================

// ListUsers 分页查询用户列表。
func (s *AdminService) ListUsers(ctx context.Context, opts repository.ListOptions) ([]*models.User, int64, error) {
	return s.userRepo.FindAll(ctx, opts)
}

// UpdateUserStatus 更新用户状态(1=正常, 0=禁用)。
// 禁用用户时同时吊销其全部会话(Redis + sc_sessions),
// 避免被禁用用户手中的 refresh token 在最长有效期内继续可用。
func (s *AdminService) UpdateUserStatus(ctx context.Context, id int64, status int16) error {
	if status != 0 && status != 1 {
		return response.NewApiError(response.ErrCodeParamInvalid, "状态值必须为 0 或 1")
	}
	if err := s.userRepo.UpdateStatus(ctx, id, status); err != nil {
		return fmt.Errorf("admin: update user status failed: %w", err)
	}
	if status == 0 {
		s.revokeAllSessions(ctx, id)
	}
	logger.Info("admin: user status updated",
		zap.Int64("user_id", id), zap.Int16("status", status))
	return nil
}

// revokeAllSessions 吊销指定用户的全部 refresh 会话(Redis + DB)。
// Redis 会话 key 按 token 索引(cache.SessionKey),无按用户索引结构,
// 借助 sc_sessions 枚举该用户的 token 后逐个删除 Redis key,再删除 DB 记录。
// 复制自 auth_service.revokeAllSessions 的最小实现(私有方法无法跨服务复用)。
func (s *AdminService) revokeAllSessions(ctx context.Context, userID int64) {
	if s.sessionRepo == nil {
		return
	}
	sessions, err := s.sessionRepo.FindByUserID(ctx, userID)
	if err != nil {
		logger.Warn("admin: list sessions for revoke failed",
			zap.Int64("user_id", userID), zap.Error(err))
	}
	if s.redis != nil {
		for _, sess := range sessions {
			_, _ = s.redis.Del(ctx, cache.SessionKey(sess.ID))
		}
	}
	if err := s.sessionRepo.DeleteByUserID(ctx, userID); err != nil {
		logger.Warn("admin: delete sessions from db failed",
			zap.Int64("user_id", userID), zap.Error(err))
	}
}

// UpdateUserQuota 更新用户配额(0=不限)。
func (s *AdminService) UpdateUserQuota(ctx context.Context, id, quotaBytes int64) error {
	if quotaBytes < 0 {
		return response.NewApiError(response.ErrCodeParamInvalid, "配额不能为负数")
	}
	if err := s.userRepo.UpdateQuota(ctx, id, quotaBytes); err != nil {
		return fmt.Errorf("admin: update user quota failed: %w", err)
	}
	logger.Info("admin: user quota updated",
		zap.Int64("user_id", id), zap.Int64("quota", quotaBytes))
	return nil
}

// UpdateUserRole 更新用户角色(admin / user)。
// 拒绝把最后一个管理员降级为普通用户,避免系统失去管理能力。
func (s *AdminService) UpdateUserRole(ctx context.Context, id int64, role string) error {
	if role != "admin" && role != "user" {
		return response.NewApiError(response.ErrCodeParamInvalid, "角色必须为 admin 或 user")
	}
	if role == "user" {
		if err := s.checkLastAdmin(ctx, id); err != nil {
			return err
		}
	}
	if err := s.userRepo.UpdateRole(ctx, id, role); err != nil {
		return fmt.Errorf("admin: update user role failed: %w", err)
	}
	logger.Info("admin: user role updated",
		zap.Int64("user_id", id), zap.String("role", role))
	return nil
}

// UpdateUserFields 原子更新用户的 status/quotaBytes/role(PATCH 语义)。
//
// status/quotaBytes/role 同处一行,使用单条 UPDATE 完成,避免此前三次独立
// UPDATE 的非原子性(中途失败会让状态与角色处于不一致的中间态)。
// 各参数为 nil 表示该字段"不修改";禁用用户(status=0)时同时吊销其全部会话。
//
// operatorID 为执行本次操作的登录管理员 ID。用于阻断"管理员修改自己的角色"
// (自降级 / 自提权):自降级后该管理员失去权限且无法自助恢复(需其他管理员
// 介入),属一类高危误操作。要变更自身角色,须由另一名管理员操作。
func (s *AdminService) UpdateUserFields(
	ctx context.Context,
	operatorID int64,
	id int64,
	status *string,
	quotaBytes *int64,
	role *string,
) error {
	// P1-2: 状态接受字符串语义(active/enabled/"1"=1,disabled/"0"=0),兼容前端发送字符串,
	// 同时也兼容数字(经 handler 转换)。非法值直接拒绝。
	var statusInt *int16
	if status != nil {
		switch *status {
		case "active", "enabled", "1":
			v := int16(1)
			statusInt = &v
		case "disabled", "0":
			v := int16(0)
			statusInt = &v
		default:
			return response.NewApiError(response.ErrCodeParamInvalid, "状态值必须为 active 或 disabled")
		}
	}
	// P1-9: 禁止管理员禁用/启用自己(与 FreezeUser 对称,避免自锁死后系统失管)。
	if statusInt != nil && operatorID == id {
		return response.NewApiError(response.ErrCodeNoPermission, "不能禁用/启用自己")
	}
	if quotaBytes != nil && *quotaBytes < 0 {
		return response.NewApiError(response.ErrCodeParamInvalid, "配额不能为负数")
	}
	if role != nil {
		if *role != "admin" && *role != "user" {
			return response.NewApiError(response.ErrCodeParamInvalid, "角色必须为 admin 或 user")
		}
		// 禁止管理员修改自己的角色:避免自降级导致无法自助恢复(详见上方注释)。
		if operatorID == id {
			return response.NewApiError(response.ErrCodeNoPermission,
				"不能修改自己的角色,请由其他管理员操作")
		}
		if *role == "user" {
			if err := s.checkLastAdmin(ctx, id); err != nil {
				return err
			}
		}
	}

	if err := s.userRepo.UpdateAdminFields(ctx, id, statusInt, quotaBytes, role); err != nil {
		return fmt.Errorf("admin: update user fields failed: %w", err)
	}
	if statusInt != nil && *statusInt == 0 {
		s.revokeAllSessions(ctx, id)
	}
	// status / role 变更后立即失效账户状态快照:该快照是 access token 的补充校验
	// (见 authservice.AuthorizeAccessToken),若不失效,降权/启用要等 TTL 才生效。
	if statusInt != nil || role != nil {
		s.invalidateAccountGuard(ctx, id)
	}
	detail := ""
	if statusInt != nil {
		detail += fmt.Sprintf("status:%d ", *statusInt)
	}
	if role != nil {
		detail += fmt.Sprintf("role:%s ", *role)
	}
	if quotaBytes != nil {
		detail += fmt.Sprintf("quota:%d ", *quotaBytes)
	}
	s.auditAdminOp(ctx, operatorID, "user_update", fmt.Sprintf("user:%d", id), detail)
	logger.Info("admin: user fields updated", zap.Int64("user_id", id))
	return nil
}

// auditAdminOp 写入高危管理操作审计(入 sc_security_logs)。
// secLogRepo 为 nil 时静默跳过(降级为仅日志),不影响主流程。
func (s *AdminService) auditAdminOp(ctx context.Context, operatorID int64, action, resource, detail string) {
	if s.secLogRepo == nil {
		return
	}
	_ = s.secLogRepo.Create(ctx, &models.SecurityLog{
		UserID:   operatorID,
		Action:   action,
		Resource: resource,
		Detail:   detail,
		Status:   "success",
	})
}

// FreezeUser 软删除(冻结)用户:仅置 frozen_at 时间戳,不删文件、不动分享。
//
// 冻结后该用户无法登录 / 刷新 / 鉴权(全链路拦截),个人空间与分享原样保留,
// 可经 RestoreUser 恢复,不做任何文件搬迁或删除(保证"可恢复")。
//
// operatorID 为执行操作的管理员 ID,用于:
//   - 禁止冻结自己(避免把自己锁死);
//   - 冻结管理员时联动 checkLastAdmin,禁止冻结最后一个管理员。
func (s *AdminService) FreezeUser(ctx context.Context, operatorID, id int64) error {
	if operatorID == id {
		return response.NewApiError(response.ErrCodeNoPermission, "不能冻结自己")
	}
	target, err := s.userRepo.FindByID(ctx, id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("admin: find user failed: %w", err)
	}
	// 冻结管理员时,避免冻结最后一个管理员导致系统失去管理能力。
	if target.Role == "admin" {
		if err := s.checkLastAdmin(ctx, id); err != nil {
			return err
		}
	}
	if err := s.userRepo.SoftDeleteUser(ctx, id, time.Now()); err != nil {
		return fmt.Errorf("admin: freeze user failed: %w", err)
	}
	s.revokeAllSessions(ctx, id)
	s.invalidateAccountGuard(ctx, id)
	// P0-2: 冻结同时吊销该用户所有 access token(旧 token 在黑名单 TTL 内全部失效)。
	// 写入"全量吊销"哨兵值而非时间戳:冻结期间即便签发新 token 也必须继续失效
	// (历史实现写 "1" 会被解析成 1970 年的时间戳,语义恰好相反)。
	if s.redis != nil {
		if err := s.redis.Set(ctx, cache.AccessTokenUserBlacklistKey(id), accessTokenRevokeAllMarker, 24*time.Hour); err != nil {
			logger.Warn("admin: revoke access tokens on freeze failed",
				zap.Int64("user_id", id), zap.Error(err))
		}
	}
	s.auditAdminOp(ctx, operatorID, "user_freeze", fmt.Sprintf("user:%d", id), "")
	logger.Info("admin: user frozen", zap.Int64("user_id", id), zap.Int64("operator_id", operatorID))
	return nil
}

// RestoreUser 恢复(解冻)被冻结的用户:清空 frozen_at,立即可重新登录。
// 幂等:目标未冻结时直接返回,避免误报失败。
func (s *AdminService) RestoreUser(ctx context.Context, operatorID, id int64) error {
	target, err := s.userRepo.FindByID(ctx, id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("admin: find user failed: %w", err)
	}
	if target.FrozenAt == nil {
		return nil
	}
	if err := s.userRepo.RestoreUser(ctx, id); err != nil {
		return fmt.Errorf("admin: restore user failed: %w", err)
	}
	s.invalidateAccountGuard(ctx, id)
	// P0-2: 恢复时清除 access token 黑名单,确保解冻后立即可登录
	if s.redis != nil {
		_, _ = s.redis.Del(ctx, cache.AccessTokenUserBlacklistKey(id))
	}
	s.auditAdminOp(ctx, operatorID, "user_unfreeze", fmt.Sprintf("user:%d", id), "")
	logger.Info("admin: user restored", zap.Int64("user_id", id), zap.Int64("operator_id", operatorID))
	return nil
}

// invalidateAccountGuard 清除账户状态/角色缓存快照,使下次请求立即回源 DB。
func (s *AdminService) invalidateAccountGuard(ctx context.Context, userID int64) {
	if s.redis == nil {
		return
	}
	if _, err := s.redis.Del(ctx, cache.AccountGuardKey(userID)); err != nil {
		logger.Warn("admin: account guard cache del failed",
			zap.Int64("user_id", userID), zap.Error(err))
	}
}

// checkLastAdmin 校验把用户 id 降级为 user 是否会令系统失去最后一个管理员。
func (s *AdminService) checkLastAdmin(ctx context.Context, id int64) error {
	target, err := s.userRepo.FindByID(ctx, id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("admin: find user failed: %w", err)
	}
	if target != nil && target.Role == "admin" && s.statChecker != nil {
		admins, err := s.statChecker.CountAdminUsers(ctx)
		if err != nil {
			return fmt.Errorf("admin: count admin users failed: %w", err)
		}
		if admins <= 1 {
			return response.NewApiError(response.ErrCodeParamInvalid, "不能降级最后一个管理员")
		}
	}
	return nil
}

// GetUser 获取用户详情(含组)。
func (s *AdminService) GetUser(ctx context.Context, id int64) (*models.User, error) {
	user, err := s.userRepo.FindByID(ctx, id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrNotFound
		}
		return nil, fmt.Errorf("admin: find user failed: %w", err)
	}
	return user, nil
}

// UnlockUserLogin 清除指定用户的登录失败锁定计数。
//
// 存在意义(R8 P2-8):登录失败锁定以**用户名**为键(阈值 5 次 / 15 分钟),
// 这是抵御密码爆破的必要条件,但副作用是 —— 任何人只要知道一个用户名,就能
// 用 5 次错误密码把该账号锁 15 分钟,循环执行即形成"针对已知账号的拒绝服务",
// 而真正的账号主人拿着正确密码也被拒之门外(锁定在密码校验之前生效)。
//
// 本方法提供**管理员补救通道**:IT 一键清掉锁定计数,用户立刻恢复登录。
// 之所以不改锁定键的维度(改成 per-(user,IP) 会削弱分布式撞库防护)、
// 也不把"正确密码可自解锁"做成默认行为(会给攻击者额外的猜测机会),
// 是因为这两者都是安全语义的取舍,应由部署方按威胁模型决定;
// 而"管理员能解锁"是无损的:它只增加一个人工确认过的恢复动作,并留审计。
func (s *AdminService) UnlockUserLogin(ctx context.Context, operatorID, id int64) error {
	user, err := s.userRepo.FindByID(ctx, id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("admin: find user failed: %w", err)
	}

	cleared := 0
	if s.redis != nil {
		// 与 auth_service.recordLoginFailure 的写键口径严格一致:
		// scope="login",key="user:" + 归一化用户名(小写+去空白)。
		// 归一化不一致会导致"解锁了但用户仍被锁",是这个修复最容易踩的坑。
		key := cache.RateLimitKey("login", "user:"+usernameutil.Normalize(user.Username))
		if _, err := s.redis.Del(ctx, key); err != nil {
			logger.Warn("admin: clear login lock failed",
				zap.Int64("user_id", id), zap.Error(err))
		} else {
			cleared++
		}
	}

	s.auditAdminOp(ctx, operatorID, "admin_unlock_login",
		"user:"+strconv.FormatInt(id, 10),
		fmt.Sprintf("管理员解锁登录失败锁定(user=%s, cleared=%d)", user.Username, cleared))
	logger.Info("admin: login lock cleared", zap.Int64("user_id", id))
	return nil
}

// CreateUserReq 管理员建号请求。
type CreateUserReq struct {
	Username   string // 必填,白名单校验
	Password   string // 必填,强度校验
	Email      string // 可选,唯一
	Role       string // 可选,默认 user;admin / user
	Status     int16  // 可选,默认 1(启用);0 = 禁用
	QuotaBytes *int64 // 可选,默认 defaultUserQuota;0 = 不限
}

// CreateUser 管理员建号入口(对应 POST /admin/users)。
//
// 解决"新部署无建号入口"的缺口:注册开关关闭时,除 `scloud create-admin` CLI
// 外没有任何创建普通用户的途径。这里复用与注册完全一致的校验口径(用户名白名单 /
// 密码强度 / 唯一性 / bcrypt 哈希),并联动创建个人空间(OnUserCreated,受
// CREATE_PERSONAL_SPACE 设置控制),避免再出现"账号存在但 /home/<username> 404"
// 的错位(见 P0-5 同类缺陷)。
//
// 与自助注册的差别:管理员可显式指定角色(含 admin)、状态、配额。
func (s *AdminService) CreateUser(ctx context.Context, req CreateUserReq) (*models.User, error) {
	// 规范化为小写(去空白),与注册/建号一致,消除大小写变体导致的个人空间错位(P0-5)。
	username := usernameutil.Normalize(req.Username)
	if !validateUsername(username) {
		return nil, response.NewApiError(response.ErrCodeParamInvalid,
			"用户名只能包含字母、数字、下划线和连字符,长度 3-64,且不能使用保留名")
	}
	if !validatePasswordStrength(req.Password) {
		return nil, response.NewApiError(response.ErrCodeParamInvalid,
			"密码强度不足,需至少 8 位且包含大写字母、小写字母和数字")
	}
	role := req.Role
	if role == "" {
		role = "user"
	}
	if role != "admin" && role != "user" {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "角色必须为 admin 或 user")
	}

	// 用户名唯一
	existing, err := s.userRepo.FindByUsername(ctx, username)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, fmt.Errorf("admin: check username failed: %w", err)
	}
	if existing != nil {
		return nil, response.ErrAlreadyExists
	}
	// 邮箱唯一(非空时)
	if req.Email != "" {
		existingByEmail, err := s.userRepo.FindByEmail(ctx, req.Email)
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, fmt.Errorf("admin: check email failed: %w", err)
		}
		if existingByEmail != nil {
			return nil, response.NewApiError(response.ErrCodeAlreadyExists, "邮箱已被注册")
		}
	}

	hashed, err := hashPassword(req.Password)
	if err != nil {
		return nil, err
	}

	quota := s.defaultUserQuota
	if req.QuotaBytes != nil {
		if *req.QuotaBytes < 0 {
			return nil, response.NewApiError(response.ErrCodeParamInvalid, "配额不能为负数")
		}
		quota = *req.QuotaBytes
	}

	status := req.Status
	if status != 0 && status != 1 {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "状态值必须为 0 或 1")
	}
	if status == 0 {
		status = 1 // 未显式传禁用 → 默认启用
	}

	var emailPtr *string
	if req.Email != "" {
		e := strings.TrimSpace(req.Email)
		emailPtr = &e
	}

	user := &models.User{
		Username:   username,
		Email:      emailPtr,
		Password:   hashed,
		Status:     status,
		Role:       role,
		QuotaBytes: quota,
	}
	if err := s.userRepo.Create(ctx, user); err != nil {
		return nil, fmt.Errorf("admin: create user failed: %w", err)
	}

	// 联动创建个人空间(受 CREATE_PERSONAL_SPACE 设置控制;nil 时跳过)
	if s.userSvc != nil {
		s.userSvc.OnUserCreated(ctx, username, user.ID)
	}

	logger.Info("admin: user created",
		zap.Int64("user_id", user.ID),
		zap.String("username", username),
		zap.String("role", role),
		zap.Int16("status", status))
	s.auditAdminOp(ctx, 0, "user_create", username, fmt.Sprintf("role:%s status:%d", role, status))

	return user, nil
}

// ============================================================================
// 组管理
// ============================================================================

// ListGroups 查询全部用户组(组数量有限,不分页)。
func (s *AdminService) ListGroups(ctx context.Context) ([]*models.Group, error) {
	return s.groupRepo.FindAll(ctx)
}

// CreateGroup 创建用户组。
func (s *AdminService) CreateGroup(ctx context.Context, name string) (*models.Group, error) {
	if name == "" {
		return nil, response.NewApiError(response.ErrCodeParamMissing, "组名不能为空")
	}

	// 检查组名是否已存在
	existing, err := s.groupRepo.FindByName(ctx, name)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, fmt.Errorf("admin: check group name failed: %w", err)
	}
	if existing != nil {
		return nil, response.ErrAlreadyExists
	}

	g := &models.Group{Name: name}
	if err := s.groupRepo.Create(ctx, g); err != nil {
		return nil, fmt.Errorf("admin: create group failed: %w", err)
	}
	logger.Info("admin: group created",
		zap.Int64("group_id", g.ID), zap.String("name", name))
	return g, nil
}

// DeleteGroup 删除用户组。关联的 sc_user_groups 由数据库 ON DELETE CASCADE 自动清理。
func (s *AdminService) DeleteGroup(ctx context.Context, id int64) error {
	if _, err := s.groupRepo.FindByID(ctx, id); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("admin: find group failed: %w", err)
	}

	// 先取成员:删除组后关联关系可能已被级联清理,届时无法再枚举出受影响的人。
	memberIDs := s.collectGroupMemberIDs(ctx, id)

	if err := s.groupRepo.Delete(ctx, id); err != nil {
		return fmt.Errorf("admin: delete group failed: %w", err)
	}

	// 组没了,成员基于组 ACL 得到的权限必须立即失效,否则最长一个
	// perm cacheTTL 内仍持有已撤销的访问权。
	s.invalidateUserPerms(ctx, memberIDs...)

	logger.Info("admin: group deleted", zap.Int64("group_id", id))
	return nil
}

// collectGroupMemberIDs 分页枚举组成员 ID。
//
// 用分页而非"取一大页":FindMembers 的 pageSize 上限为 500,固定取 500 会在
// 成员更多的组上静默丢人(项目内 admin-groups 曾因同类写法丢过成员)。
// 枚举失败时返回已收集到的部分并记日志 —— 失效范围宁可少也不能中断删除流程,
// 遗漏的部分由 userGroupCacheTTL 短 TTL 兜底。
func (s *AdminService) collectGroupMemberIDs(ctx context.Context, groupID int64) []int64 {
	const pageSize = 500

	var ids []int64
	for page := 1; ; page++ {
		members, total, err := s.groupRepo.FindMembers(ctx, groupID, page, pageSize, "")
		if err != nil {
			logger.Warn("admin: enumerate group members failed",
				zap.Int64("group_id", groupID),
				zap.Int("page", page),
				zap.Error(err))
			return ids
		}
		for _, m := range members {
			ids = append(ids, m.ID)
		}
		if len(members) == 0 || int64(page*pageSize) >= total {
			return ids
		}
	}
}

// AddUserToGroup 将用户加入组。
func (s *AdminService) AddUserToGroup(ctx context.Context, userID, groupID int64) error {
	if err := s.groupRepo.AddUserToGroup(ctx, userID, groupID); err != nil {
		return fmt.Errorf("admin: add user to group failed: %w", err)
	}
	// 入组即获得该组全部 ACL 授予,同样需要让缓存立即反映新身份,
	// 否则管理员刚点完"添加"却看不到效果,会误判为操作失败。
	s.invalidateUserPerms(ctx, userID)
	return nil
}

// RemoveUserFromGroup 将用户移出组。
func (s *AdminService) RemoveUserFromGroup(ctx context.Context, userID, groupID int64) error {
	if err := s.groupRepo.RemoveUserFromGroup(ctx, userID, groupID); err != nil {
		return fmt.Errorf("admin: remove user from group failed: %w", err)
	}
	// 退组是撤权动作,必须即时生效。
	s.invalidateUserPerms(ctx, userID)
	return nil
}

// invalidatePathACL 让"某路径子树的 ACL 变更"立即生效:清权限缓存 + 广播索引脏标记。
//
// 团队空间的成员授权直写 sc_acl_users(不经过 PermissionService 的 Set*ACL),
// 若只按用户吊销权限缓存,索引文档里的 userIds 会保留旧授权 ——
// 被移出空间的成员依旧能搜到该空间文档(搜索结果泄漏元数据),新增成员则搜不到,
// 两者都要等人工全量重建才纠正。走 PermissionService 的同一入口可避免口径漂移。
func (s *AdminService) invalidatePathACL(ctx context.Context, path string) {
	if s.permInvalid == nil || path == "" {
		return
	}
	s.permInvalid.InvalidateCacheByPath(ctx, path)
}

// invalidateUserPerms 逐个吊销给定用户的有效权限缓存。
func (s *AdminService) invalidateUserPerms(ctx context.Context, userIDs ...int64) {
	if s.permInvalid == nil {
		return
	}
	for _, uid := range userIDs {
		s.permInvalid.InvalidateUserPerms(ctx, uid)
	}
}

// GetUserGroups 查询用户所属的组。
func (s *AdminService) GetUserGroups(ctx context.Context, userID int64) ([]*models.Group, error) {
	return s.groupRepo.FindGroupsByUserID(ctx, userID)
}

// ListGroupMembers 分页查询组成员(含用户基础信息),keyword 模糊匹配 username/nickname。
// 供管理后台替代"固定拉取 500 用户 + 客户端过滤"的旧实现(超 500 会丢成员)。
func (s *AdminService) ListGroupMembers(ctx context.Context, groupID int64, page, pageSize int, keyword string) ([]*models.User, int64, error) {
	if _, err := s.groupRepo.FindByID(ctx, groupID); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, 0, response.ErrNotFound
		}
		return nil, 0, fmt.Errorf("admin: find group failed: %w", err)
	}
	users, total, err := s.groupRepo.FindMembers(ctx, groupID, page, pageSize, keyword)
	if err != nil {
		return nil, 0, fmt.Errorf("admin: list group members failed: %w", err)
	}
	return users, total, nil
}

// ============================================================================
// 团队空间管理
//
// 空间 = 元信息(sc_team_spaces) + 一个真实目录(/shared/<name>) + 成员的用户级 ACL。
// 三者必须同生命周期:ACL 挂在节点上,没有目录映射时成员名单只是一份通讯录 ——
// 加了人也拿不到任何访问权(这正是本次打通的洞)。
// ============================================================================

// TeamSpaceMemberItem 空间成员及其在该空间根目录上的权限位掩码。
type TeamSpaceMemberItem struct {
	User *models.User
	Perm int16
}

// validateTeamSpacePerm 校验成员权限位掩码。
//
// 允许除 0 以外的任意位组合(含 Share/Delete)。显式 0 被拒:成员存在的意义就是
// 获得访问权,0 权限等价于"不该加这个人",让调用方先移除成员而不是留下一条
// 什么也做不了的名册记录。
func validateTeamSpacePerm(perm int) error {
	if perm == 0 {
		return response.NewApiError(response.ErrCodeParamInvalid, "成员权限不能为空(至少授予一项)")
	}
	if err := validatePermMask(perm); err != nil {
		return err
	}
	return nil
}

// teamSpaceMemberPerm 新成员的默认权限位掩码:Read|Write|Upload|Download。
//
// 为什么不含 Delete(4)与 Share(8):
//   - 成员仍可删除/重命名**自己上传**的节点 —— 权限计算对节点属主短路为全权限,
//     所以"误传了想删掉"不受影响;
//   - 处置他人文件(不可逆)与把团队内容对外分享(权限扩张)留给空间所有者与管理员。
//
// 掩码随成员行一起落库(sc_team_space_members.perm),便于审计与后续按成员调整。
const teamSpaceMemberPerm = int16(PermRead | PermWrite | PermUpload | PermDownload)

// validateTeamSpaceName 校验空间名称能不能当目录名用。
//
// 空间名会成为 /shared/<name> 的一段,故必须排除路径分隔符与各平台文件名保留字符;
// 但**不**套用用户名的 ASCII 白名单 —— 团队空间是给人看的名字,中文名是常态。
// teamSpaceIconMaxLen 图标短名长度上限,与 sc_team_spaces.icon 的 VARCHAR(64) 对齐。
const teamSpaceIconMaxLen = 64

// normalizeTeamSpaceIcon 校验并归一化团队空间图标短名。
//
// 只做「长度 + 字符集」校验,不做白名单:图标集随前端增删,把它写进后端白名单会让
// "新增一个可选图标"变成一次后端发版;而渲染侧(createIcon)对未映射的名称只会留空,
// 不会产生坏数据或安全问题(该字段仅用于 class 拼接,且字符集已排除空白与引号)。
//
// 空串合法,语义是"用前端默认图标"。
func normalizeTeamSpaceIcon(icon string) (string, error) {
	icon = strings.TrimSpace(icon)
	if icon == "" {
		return "", nil
	}
	if len(icon) > teamSpaceIconMaxLen {
		return "", response.NewApiError(response.ErrCodeParamInvalid, "图标名过长")
	}
	for _, r := range icon {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '_', r == '-':
			continue
		default:
			return "", response.NewApiError(response.ErrCodeParamInvalid,
				"图标名只能包含字母、数字、下划线与连字符")
		}
	}
	return icon, nil
}

func validateTeamSpaceName(name string) error {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return response.NewApiError(response.ErrCodeParamMissing, "空间名称不能为空")
	}
	if trimmed == "." || trimmed == ".." {
		return response.NewApiError(response.ErrCodeParamInvalid, "空间名称不可为 . 或 ..")
	}
	if strings.HasPrefix(trimmed, ".") {
		return response.NewApiError(response.ErrCodeParamInvalid, "空间名称不可以点号开头")
	}
	if strings.ContainsAny(trimmed, "/\\:*?\"<>|") {
		return response.NewApiError(response.ErrCodeParamInvalid, `空间名称不能包含 / \ : * ? " < > |`)
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			return response.NewApiError(response.ErrCodeParamInvalid, "空间名称不能包含控制字符")
		}
	}
	if len([]rune(trimmed)) > 64 {
		return response.NewApiError(response.ErrCodeParamInvalid, "空间名称过长(最多 64 字)")
	}
	return nil
}

// TeamSpaceSummary 空间列表条目 = 空间元信息 + 成员数 + 占用字节。
type TeamSpaceSummary struct {
	Space       *models.TeamSpace
	MemberCount int64
	UsageBytes  int64
}

// ListTeamSpaces 查询全部团队空间及其统计(成员数 / 占用)。
//
// 成员数用单条 GROUP BY 批量取;占用逐空间用 ListSubtreeByPath 求和 —— 空间数量有限,
// 逐个统计是可接受的代价;无根目录(旧数据未回填)的空间占用记为 0。
// MyTeamSpaceItem 成员视角的团队空间条目 = 空间元信息 + 本人权限 + 成员数 + 占用字节。
type MyTeamSpaceItem struct {
	Space       *models.TeamSpace
	MyPerm      int16
	MemberCount int64
	UsageBytes  int64
}

// ListMyTeamSpaces 查询当前用户作为成员所属的团队空间(含本人权限 / 成员数 / 占用)。
func (s *AdminService) ListMyTeamSpaces(ctx context.Context, userID int64) ([]*MyTeamSpaceItem, error) {
	spaces, perms, err := s.teamSpaceRepo.FindSpacesByUser(ctx, userID)
	if err != nil {
		return nil, fmt.Errorf("admin: list my team spaces failed: %w", err)
	}

	ids := make([]int64, 0, len(spaces))
	for _, ts := range spaces {
		ids = append(ids, ts.ID)
	}
	counts, err := s.teamSpaceRepo.CountMembersBySpaces(ctx, ids)
	if err != nil {
		return nil, fmt.Errorf("admin: count my team space members failed: %w", err)
	}

	items := make([]*MyTeamSpaceItem, 0, len(spaces))
	for _, ts := range spaces {
		var usage int64
		if ts.RootPath != "" {
			if usage, err = s.teamSpaceDir.SubtreeUsage(ctx, ts.RootPath); err != nil {
				return nil, fmt.Errorf("admin: my team space usage failed: %w", err)
			}
		}
		items = append(items, &MyTeamSpaceItem{
			Space:       ts,
			MyPerm:      perms[ts.ID],
			MemberCount: counts[ts.ID],
			UsageBytes:  usage,
		})
	}
	return items, nil
}

func (s *AdminService) ListTeamSpaces(ctx context.Context) ([]*TeamSpaceSummary, error) {
	spaces, err := s.teamSpaceRepo.FindAll(ctx)
	if err != nil {
		return nil, fmt.Errorf("admin: list team spaces failed: %w", err)
	}

	ids := make([]int64, 0, len(spaces))
	for _, ts := range spaces {
		ids = append(ids, ts.ID)
	}
	counts, err := s.teamSpaceRepo.CountMembersBySpaces(ctx, ids)
	if err != nil {
		return nil, fmt.Errorf("admin: count team space members failed: %w", err)
	}

	summaries := make([]*TeamSpaceSummary, 0, len(spaces))
	for _, ts := range spaces {
		var usage int64
		if ts.RootPath != "" {
			if usage, err = s.teamSpaceDir.SubtreeUsage(ctx, ts.RootPath); err != nil {
				return nil, fmt.Errorf("admin: team space usage failed: %w", err)
			}
		}
		summaries = append(summaries, &TeamSpaceSummary{
			Space:       ts,
			MemberCount: counts[ts.ID],
			UsageBytes:  usage,
		})
	}
	return summaries, nil
}

// CreateTeamSpace 创建团队空间。ownerID 为创建者(管理员)的用户 ID。
//
// 顺序:校验 → 建目录 → 落空间行。反过来(先插行再建目录)一旦建目录失败就得补偿
// 删除行,徒增一个会失败的状态机;而先建目录即使后续插入失败,留下的目录也会被
// 重试的同名创建**拒绝复用**(见 CreateDir),不会变成"两个空间共用一份内容"。
func (s *AdminService) CreateTeamSpace(ctx context.Context, name, description, icon string, ownerID int64) (*models.TeamSpace, error) {
	name = strings.TrimSpace(name)
	if err := validateTeamSpaceName(name); err != nil {
		return nil, err
	}
	icon, err := normalizeTeamSpaceIcon(icon)
	if err != nil {
		return nil, err
	}

	existing, err := s.teamSpaceRepo.FindByName(ctx, name)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, fmt.Errorf("admin: check team space name failed: %w", err)
	}
	if existing != nil {
		return nil, response.ErrAlreadyExists
	}

	node, err := s.teamSpaceDir.CreateDir(ctx, sharedRootPath+"/"+name, ownerID)
	if err != nil {
		if errors.Is(err, response.ErrAlreadyExists) {
			// 空间名在库里是空闲的,但 /shared 下已有同名目录(例如旧空间改名后留下的)。
			// 换一个名字即可,不能静默复用那份内容。
			return nil, response.NewApiError(response.ErrCodeAlreadyExists,
				"共享空间下已存在同名目录,请更换名称")
		}
		return nil, fmt.Errorf("admin: create team space dir failed: %w", err)
	}

	ts := &models.TeamSpace{Name: name, Description: description, Icon: icon, OwnerID: ownerID, RootPath: node.Path}
	if err := s.teamSpaceRepo.Create(ctx, ts); err != nil {
		return nil, fmt.Errorf("admin: create team space failed: %w", err)
	}
	logger.Info("admin: team space created",
		zap.Int64("team_space_id", ts.ID), zap.String("name", name),
		zap.String("root_path", ts.RootPath), zap.Int64("owner_id", ownerID))
	return ts, nil
}

// ensureTeamSpaceRoot 确保空间根目录存在,必要时回填 root_path,返回其节点。
//
// 旧数据自愈:000017 之前创建的空间没有目录映射(root_path 为空)。首次加成员或
// 删空间时在此补齐 —— 不在迁移里做,是因为迁移期无法可靠确定目录属主。
func (s *AdminService) ensureTeamSpaceRoot(ctx context.Context, ts *models.TeamSpace) (*models.Node, error) {
	path := ts.RootPath
	needPersist := path == ""
	if needPersist {
		path = sharedRootPath + "/" + ts.Name
	}

	node, err := s.teamSpaceDir.EnsureDir(ctx, path, ts.OwnerID)
	if err != nil {
		return nil, fmt.Errorf("admin: ensure team space root failed: %w", err)
	}

	if needPersist || ts.RootPath != node.Path {
		if err := s.teamSpaceRepo.UpdateRootPath(ctx, ts.ID, node.Path); err != nil {
			return nil, fmt.Errorf("admin: persist team space root failed: %w", err)
		}
		ts.RootPath = node.Path
	}
	return node, nil
}

// GetTeamSpace 查询单个团队空间(不存在返回 ErrNotFound)。
func (s *AdminService) GetTeamSpace(ctx context.Context, id int64) (*models.TeamSpace, error) {
	ts, err := s.teamSpaceRepo.FindByID(ctx, id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrNotFound
		}
		return nil, fmt.Errorf("admin: find team space failed: %w", err)
	}
	return ts, nil
}

// UpdateTeamSpace 更新团队空间的名称与描述。
//
// **改名不改目录**:root_path 创建后不变。移动目录需要重写整棵子树的 path 并逐层
// 失效权限缓存(operation_service.Rename 的职责),在管理端重写这套逻辑极易漏失效,
// 因此名称只承担展示职责;调用方(管理页)应把这个语义告知管理员。
func (s *AdminService) UpdateTeamSpace(ctx context.Context, id int64, name, description, icon string) (*models.TeamSpace, error) {
	name = strings.TrimSpace(name)
	if err := validateTeamSpaceName(name); err != nil {
		return nil, err
	}
	icon, err := normalizeTeamSpaceIcon(icon)
	if err != nil {
		return nil, err
	}

	ts, err := s.teamSpaceRepo.FindByID(ctx, id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrNotFound
		}
		return nil, fmt.Errorf("admin: find team space failed: %w", err)
	}
	// 改名时校验新名不与其它空间冲突。
	if name != ts.Name {
		existing, ferr := s.teamSpaceRepo.FindByName(ctx, name)
		if ferr != nil && !errors.Is(ferr, gorm.ErrRecordNotFound) {
			return nil, fmt.Errorf("admin: check team space name failed: %w", ferr)
		}
		if existing != nil && existing.ID != id {
			return nil, response.ErrAlreadyExists
		}
	}
	ts.Name = name
	ts.Description = description
	ts.Icon = icon
	if err := s.teamSpaceRepo.Update(ctx, ts); err != nil {
		return nil, fmt.Errorf("admin: update team space failed: %w", err)
	}
	logger.Info("admin: team space updated", zap.Int64("team_space_id", id), zap.String("name", name))
	return ts, nil
}

// DeleteTeamSpace 删除团队空间:回收成员访问权 → 软删根目录子树 → 删空间行。
//
// 删除顺序:先回收 ACL(成员立即失去访问权)→ 再软删目录子树(进回收站,可恢复)→
// 最后删空间行。空间删了,目录不再有意义地保留 —— 否则留下一个无主的孤儿目录;
// 而软删(而非硬删)保证子树里的用户文件仍可在回收站保留期内还原。
// 成员的 sc_team_space_members 行由数据库 ON DELETE CASCADE 清理。
func (s *AdminService) DeleteTeamSpace(ctx context.Context, user *UserContext, id int64) error {
	ts, err := s.teamSpaceRepo.FindByID(ctx, id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("admin: find team space failed: %w", err)
	}

	// 成员行会随空间行级联消失,先把受影响的人收集起来(ACL 回收 + 缓存失效都要用)。
	memberIDs := s.collectTeamSpaceMemberIDs(ctx, id)

	// 1. 回收 ACL:在删空间行之前做,失败则整体返回错误(空间行仍在,可重试)。
	// 反过来的顺序会让 ACL 行成为无主残留 —— 成员已不在名单里,却仍能访问目录。
	if ts.RootPath != "" {
		node, ferr := s.teamSpaceDir.EnsureDir(ctx, ts.RootPath, ts.OwnerID)
		if ferr != nil {
			return fmt.Errorf("admin: resolve team space root failed: %w", ferr)
		}
		for _, uid := range memberIDs {
			if rerr := s.teamSpaceDir.RemoveUserPerm(ctx, node.ID, uid); rerr != nil {
				return fmt.Errorf("admin: revoke team space acl failed: %w", rerr)
			}
		}
	}

	// 2. 软删空间根目录子树(进回收站)。spaceRemover 为 nil 时跳过(测试/独立进程)。
	if ts.RootPath != "" && s.spaceRemover != nil {
		if rerr := s.spaceRemover.RemoveSubtreeToTrash(ctx, user, ts.RootPath); rerr != nil {
			return fmt.Errorf("admin: remove team space subtree failed: %w", rerr)
		}
	}

	// 3. 删空间行。
	if err := s.teamSpaceRepo.Delete(ctx, id); err != nil {
		return fmt.Errorf("admin: delete team space failed: %w", err)
	}

	// 撤权必须即时生效,否则最长一个 perm cacheTTL 内成员仍持有已回收的访问权;
	// 并重建子树索引文档,避免被移除的成员继续从搜索里看到该空间内容。
	s.invalidatePathACL(ctx, ts.RootPath)
	s.invalidateUserPerms(ctx, memberIDs...)

	logger.Info("admin: team space deleted",
		zap.Int64("team_space_id", id), zap.Int("revoked_members", len(memberIDs)),
		zap.String("root_path", ts.RootPath))
	return nil
}

// collectTeamSpaceMemberIDs 分页枚举空间成员 ID。
//
// 用分页而非"取一大页":成员更多时会静默丢人,丢掉的成员 ACL 将无法回收。
// 枚举失败时返回已收集到的部分并记日志 —— 撤权范围宁可少也不能中断删除流程。
func (s *AdminService) collectTeamSpaceMemberIDs(ctx context.Context, spaceID int64) []int64 {
	const pageSize = 500

	var ids []int64
	for page := 1; ; page++ {
		members, err := s.teamSpaceRepo.FindMembersWithPerm(ctx, spaceID, page, pageSize)
		if err != nil {
			logger.Warn("admin: enumerate team space members failed",
				zap.Int64("team_space_id", spaceID),
				zap.Int("page", page),
				zap.Error(err))
			return ids
		}
		for _, m := range members {
			ids = append(ids, m.UserID)
		}
		if len(members) < pageSize {
			return ids
		}
	}
}

// ListTeamSpaceMembers 分页查询空间成员(含用户基础信息与权限位),
// keyword 模糊匹配 username/nickname。
func (s *AdminService) ListTeamSpaceMembers(ctx context.Context, spaceID int64, page, pageSize int, keyword string) ([]*TeamSpaceMemberItem, int64, error) {
	if _, err := s.teamSpaceRepo.FindByID(ctx, spaceID); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, 0, response.ErrNotFound
		}
		return nil, 0, fmt.Errorf("admin: find team space failed: %w", err)
	}
	users, total, err := s.teamSpaceRepo.FindMembers(ctx, spaceID, page, pageSize, keyword)
	if err != nil {
		return nil, 0, fmt.Errorf("admin: list team space members failed: %w", err)
	}

	// 权限位与用户信息分开取:列表要 JOIN 用户表拿昵称,权限位只需成员表一列。
	userIDs := make([]int64, 0, len(users))
	for _, u := range users {
		userIDs = append(userIDs, u.ID)
	}
	perms, err := s.teamSpaceRepo.FindPermsByUserIDs(ctx, spaceID, userIDs)
	if err != nil {
		return nil, 0, fmt.Errorf("admin: load team space member perms failed: %w", err)
	}

	items := make([]*TeamSpaceMemberItem, 0, len(users))
	for _, u := range users {
		items = append(items, &TeamSpaceMemberItem{User: u, Perm: perms[u.ID]})
	}
	return items, total, nil
}

// AddUserToTeamSpace 将用户加入团队空间,并在空间根目录上授予其用户级 ACL。
//
// 顺序:先写 ACL(授权)→ 再写成员行(登记)。反过来一旦 ACL 写失败,名单里已有该
// 用户却拿不到任何权限,界面显示"已加入"而实际无权;先授权后登记时失败不会留下
// 半状态,重试即可。
func (s *AdminService) AddUserToTeamSpace(ctx context.Context, userID, spaceID int64, perm int16) error {
	// perm 为 0 表示"未指定",用默认掩码;显式给了就按调用方的来(并校验)。
	if perm == 0 {
		perm = teamSpaceMemberPerm
	} else if err := validateTeamSpacePerm(int(perm)); err != nil {
		return err
	}

	// 先校验用户存在:成员表对 user_id 有外键,不预校验会把"用户不存在"以
	// 数据库约束错误(500)的形式抛出去。
	if _, err := s.userRepo.FindByID(ctx, userID); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("admin: find user failed: %w", err)
	}

	ts, err := s.teamSpaceRepo.FindByID(ctx, spaceID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("admin: find team space failed: %w", err)
	}

	node, err := s.ensureTeamSpaceRoot(ctx, ts)
	if err != nil {
		return err
	}

	// 写成员行前记录旧状态,失败时回滚 ACL,避免留下"有 ACL 无成员"的半状态。
	prevPerms, prevErr := s.teamSpaceRepo.FindPermsByUserIDs(ctx, spaceID, []int64{userID})
	prevPerm, existed := prevPerms[userID]

	if err := s.teamSpaceDir.SetUserPerm(ctx, node.ID, userID, perm); err != nil {
		return err
	}
	// SetMember 是 upsert:重复添加同一成员刷新掩码,而不是撞主键报 500。
	if err := s.teamSpaceRepo.SetMember(ctx, userID, spaceID, perm); err != nil {
		if prevErr == nil && existed {
			_ = s.teamSpaceDir.SetUserPerm(ctx, node.ID, userID, prevPerm)
		} else {
			_ = s.teamSpaceDir.RemoveUserPerm(ctx, node.ID, userID)
		}
		return fmt.Errorf("admin: add user to team space failed: %w", err)
	}

	// 入空间即获得该目录的访问权,必须让缓存立即反映新身份;
	// 同时重建空间根子树的索引文档(索引里的 userIds 要带上新成员)。
	s.invalidateUserPerms(ctx, userID)
	s.invalidatePathACL(ctx, ts.RootPath)
	return nil
}

// UpdateTeamSpaceMemberPerm 调整已有成员在空间根目录上的权限位掩码。
//
// 成员行与 ACL 行必须一起改:只改成员行则界面显示新权限而实际访问权未变,
// 只改 ACL 行则下次读成员列表会把掩码覆盖回旧值(它以成员行为准)。
func (s *AdminService) UpdateTeamSpaceMemberPerm(ctx context.Context, userID, spaceID int64, perm int16) error {
	if err := validateTeamSpacePerm(int(perm)); err != nil {
		return err
	}

	ts, err := s.teamSpaceRepo.FindByID(ctx, spaceID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("admin: find team space failed: %w", err)
	}

	// 必须是已有成员:否则会顺手把非成员变成成员(SetMember 是 upsert),
	// 一个"调整权限"的请求不该产生"新增成员"的副作用。
	perms, err := s.teamSpaceRepo.FindPermsByUserIDs(ctx, spaceID, []int64{userID})
	if err != nil {
		return fmt.Errorf("admin: check team space member failed: %w", err)
	}
	if _, ok := perms[userID]; !ok {
		return response.ErrNotFound
	}

	node, err := s.ensureTeamSpaceRoot(ctx, ts)
	if err != nil {
		return err
	}

	if err := s.teamSpaceDir.SetUserPerm(ctx, node.ID, userID, perm); err != nil {
		return err
	}
	if err := s.teamSpaceRepo.SetMember(ctx, userID, spaceID, perm); err != nil {
		return fmt.Errorf("admin: update team space member perm failed: %w", err)
	}

	// 权限变更必须即时生效(放宽与收紧都是),索引文档的 userIds 也要按新掩码重建。
	s.invalidateUserPerms(ctx, userID)
	s.invalidatePathACL(ctx, ts.RootPath)
	logger.Info("admin: team space member perm updated",
		zap.Int64("team_space_id", spaceID), zap.Int64("user_id", userID), zap.Int16("perm", perm))
	return nil
}

// RemoveUserFromTeamSpace 将用户移出团队空间,并回收其在空间根目录上的 ACL。
// 退空间是撤权动作,必须即时生效。
func (s *AdminService) RemoveUserFromTeamSpace(ctx context.Context, userID, spaceID int64) error {
	ts, err := s.teamSpaceRepo.FindByID(ctx, spaceID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("admin: find team space failed: %w", err)
	}

	if err := s.teamSpaceRepo.RemoveUserFromSpace(ctx, userID, spaceID); err != nil {
		return fmt.Errorf("admin: remove user from team space failed: %w", err)
	}

	// 回收 ACL。用 EnsureDir(幂等)而不是"查不到就跳过":空间仍存在,根目录缺失
	// 属于异常状态,补齐后再删权限行,避免留下指向不存在节点的孤儿授权。
	// root_path 为空是 000017 之前的旧数据 —— 那时从未授予过 ACL,无需回收。
	if ts.RootPath != "" {
		node, nerr := s.ensureTeamSpaceRoot(ctx, ts)
		if nerr != nil {
			return nerr
		}
		if rerr := s.teamSpaceDir.RemoveUserPerm(ctx, node.ID, userID); rerr != nil {
			return rerr
		}
	}

	// 撤权:除按用户吊销缓存外,还要重建子树索引文档 —— 否则该成员仍能从
	// 搜索里搜到(并看到路径/文件名)已被移出的空间内容。
	s.invalidatePathACL(ctx, ts.RootPath)
	s.invalidateUserPerms(ctx, userID)
	return nil
}

// ============================================================================
// 存储后端管理
// ============================================================================

// ListStorageBackends 查询全部存储后端(不返回解密后的敏感字段)。
func (s *AdminService) ListStorageBackends(ctx context.Context) ([]*models.StorageBackend, error) {
	return s.storageRepo.FindAll(ctx)
}

// GetStorageBackend 查询单个存储后端。
func (s *AdminService) GetStorageBackend(ctx context.Context, id string) (*models.StorageBackend, error) {
	sb, err := s.storageRepo.FindByID(ctx, id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrNotFound
		}
		return nil, fmt.Errorf("admin: find storage backend failed: %w", err)
	}
	return sb, nil
}

// CreateStorageBackend 新增存储后端。
//
// 敏感字段(accessKey/secretKey/password)使用 AES-GCM 加密后存入 Config(JSON)。
// 创建后不自动注册到 storage.Manager(需重启或手动 reload 生效)。
func (s *AdminService) CreateStorageBackend(
	ctx context.Context,
	id, name, driver, mountPath string,
	config map[string]any,
	isDefault bool,
) (*models.StorageBackend, error) {
	if id == "" || name == "" || driver == "" {
		return nil, response.NewApiError(response.ErrCodeParamMissing, "id/name/driver 不能为空")
	}

	// 加密敏感字段
	encryptedConfig, err := s.encryptBackendConfig(config, driver)
	if err != nil {
		return nil, err
	}

	sb := &models.StorageBackend{
		ID:        id,
		Name:      name,
		Driver:    driver,
		Config:    encryptedConfig,
		MountPath: mountPath,
		IsDefault: isDefault,
	}
	if err := s.storageRepo.Create(ctx, sb); err != nil {
		return nil, fmt.Errorf("admin: create storage backend failed: %w", err)
	}
	logger.Info("admin: storage backend created",
		zap.String("id", id), zap.String("driver", driver))
	return sb, nil
}

// UpdateStorageBackend 修改存储后端(PATCH 语义)。
//
// name/mountPath/isDefault 为 nil 表示"未传,不修改";
// 需显式清空时传空串/false。此前的非指针写法无法区分"未传"与"清空",
// 且 IsDefault 每次都会被覆盖为 false。
// config 为 nil 表示不修改,非 nil 时整体替换(敏感字段加密后写入)。
func (s *AdminService) UpdateStorageBackend(
	ctx context.Context,
	id string,
	name, mountPath *string,
	config map[string]any,
	isDefault *bool,
) (*models.StorageBackend, error) {
	sb, err := s.storageRepo.FindByID(ctx, id)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrNotFound
		}
		return nil, fmt.Errorf("admin: find storage backend failed: %w", err)
	}

	if name != nil {
		sb.Name = *name
	}
	if mountPath != nil {
		sb.MountPath = *mountPath
	}
	if config != nil {
		// P1-1: 深合并而非整体替换 —— 先以既有 Config 为基准(敏感字段已是密文),
		// 仅用请求中"显式出现且非掩码占位"的字段覆盖,避免编辑 name/mountPath/默认开关时
		// 把 S3/WebDAV 密钥一并抹除。敏感字段只对请求中"新提交的明文"加密,
		// 不在请求中的敏感字段保留既有密文(不重复加密,避免双重加密)。
		merged := map[string]any{}
		if len(sb.Config) > 0 {
			_ = json.Unmarshal(sb.Config, &merged)
		}
		sensitive := storage.SensitiveFieldsForDriver(sb.Driver)
		for k, v := range config {
			if s, ok := v.(string); ok && s == "__encrypted__" {
				continue // 前端回传的掩码占位,跳过,保留既有值
			}
			if s.masterKey != "" {
				isSensitive := false
				for _, f := range sensitive {
					if f == k {
						isSensitive = true
						break
					}
				}
				if isSensitive {
					if sv, ok := v.(string); ok && sv != "" {
						enc, err := storage.EncryptValue(s.masterKey, sv)
						if err != nil {
							return nil, fmt.Errorf("admin: encrypt field %s failed: %w", k, err)
						}
						merged[k] = enc
						continue
					}
					// 敏感字段提交空串:保留既有密文(如需清空应走独立流程)
					continue
				}
			}
			merged[k] = v
		}
		data, err := json.Marshal(merged)
		if err != nil {
			return nil, fmt.Errorf("admin: merge storage config failed: %w", err)
		}
		sb.Config = datatypes.JSON(data)
	}
	if isDefault != nil {
		sb.IsDefault = *isDefault
	}

	if err := s.storageRepo.Update(ctx, sb); err != nil {
		return nil, fmt.Errorf("admin: update storage backend failed: %w", err)
	}
	logger.Info("admin: storage backend updated", zap.String("id", id))
	return sb, nil
}

// DeleteStorageBackend 删除存储后端。
// 若仍有节点引用该存储(storage_id),拒绝删除并返回明确错误,
// 避免删除后这些节点的内容永久不可读。
func (s *AdminService) DeleteStorageBackend(ctx context.Context, id string) error {
	if _, err := s.storageRepo.FindByID(ctx, id); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("admin: find storage backend failed: %w", err)
	}
	if s.statChecker != nil {
		refCount, err := s.statChecker.CountNodesByStorageID(ctx, id)
		if err != nil {
			return fmt.Errorf("admin: count nodes by storage failed: %w", err)
		}
		if refCount > 0 {
			return response.NewApiError(response.ErrCodeParamInvalid,
				fmt.Sprintf("存储后端仍被 %d 个文件引用,请先迁移或删除相关文件", refCount))
		}
	}
	if err := s.storageRepo.Delete(ctx, id); err != nil {
		return fmt.Errorf("admin: delete storage backend failed: %w", err)
	}
	logger.Info("admin: storage backend deleted", zap.String("id", id))
	return nil
}

// ============================================================================
// 内部方法
// ============================================================================

// encryptBackendConfig 加密后端配置中的敏感字段,返回 datatypes.JSON。
//
// 敏感字段名由 storage.sensitiveFields 定义:
//   - s3:     accessKey, secretKey
//   - webdav: password
//   - local:  无
func (s *AdminService) encryptBackendConfig(config map[string]any, driver string) (datatypes.JSON, error) {
	if config == nil {
		config = make(map[string]any)
	}

	// 获取该驱动的敏感字段列表
	fields := storage.SensitiveFieldsForDriver(driver)

	if s.masterKey != "" && len(fields) > 0 {
		for _, field := range fields {
			val, exists := config[field]
			if !exists {
				continue
			}
			plaintext, ok := val.(string)
			if !ok || plaintext == "" {
				continue
			}
			encrypted, err := storage.EncryptValue(s.masterKey, plaintext)
			if err != nil {
				return nil, fmt.Errorf("admin: encrypt field %s failed: %w", field, err)
			}
			config[field] = encrypted
		}
	}

	data, err := json.Marshal(config)
	if err != nil {
		return nil, fmt.Errorf("admin: marshal config failed: %w", err)
	}
	return datatypes.JSON(data), nil
}
