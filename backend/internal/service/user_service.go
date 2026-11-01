// Package service 的用户生命周期管理。
//
// user_service.go 实现:
//   - CreatePersonalSpace: 为新用户创建个人空间目录 + ACL
//
// 设计原则:
//   - 个人空间创建与用户创建解耦,由各用户创建入口(Register/OAuth/OrgSync/Admin)统一调用。
//   - 是否创建由管理员通过系统设置 CREATE_PERSONAL_SPACE 控制(默认关闭)。
//   - 个人空间路径为 /home/<username>,物理存储路径用 username_userid 格式(用户改名不影响物理路径)。
package service

import (
	"context"
	"errors"

	"go.uber.org/zap"
	"gorm.io/gorm"

	"scloud/internal/models"
	"scloud/internal/pkg/id"
	"scloud/internal/pkg/logger"
	"scloud/internal/repository"
)

// ============================================================================
// UserService — 用户生命周期服务
// ============================================================================

// UserService 负责用户创建后的副作用(个人空间、默认 ACL 等)。
// 与 AuthService 的用户 CRUD 解耦,由各入口(Register/OAuth/OrgSync/Admin)统一调用。
type UserService struct {
	nodeRepo         repository.NodeRepository
	aclRepo          repository.ACLRepository
	defaultStorageID string
	settingSvc       SettingService
}

// NewUserService 创建用户生命周期服务实例。
//
// 参数:
//   - nodeRepo: 节点仓储(创建目录节点)
//   - aclRepo: ACL 仓储(设置用户权限)
//   - defaultStorageID: 默认存储后端 ID
//   - settingSvc: 系统设置服务(读取 CREATE_PERSONAL_SPACE 开关)
func NewUserService(
	nodeRepo repository.NodeRepository,
	aclRepo repository.ACLRepository,
	defaultStorageID string,
	settingSvc SettingService,
) *UserService {
	return &UserService{
		nodeRepo:         nodeRepo,
		aclRepo:          aclRepo,
		defaultStorageID: defaultStorageID,
		settingSvc:       settingSvc,
	}
}

// OnUserCreated 用户创建后的统一钩子。
//
// 在以下入口调用:
//   - AuthService.Register(注册)
//   - AuthService.HandleOAuthCallback(OAuth 首次登录自动建号)
//   - OrgSyncService.createNewUser(组织同步建号)
//   - OrgSyncHandler(task)的 createNewUser(定时同步建号)
//
// 当前行为:若 CREATE_PERSONAL_SPACE=true,创建 /home/<username> + ACL。
func (s *UserService) OnUserCreated(ctx context.Context, username string, userID int64) {
	s.createPersonalSpace(ctx, username, userID)
}

// ============================================================================
// 个人空间创建
// ============================================================================

// createPersonalSpace 为新用户创建个人空间目录 /home/<username> + ACL。
// 仅当系统设置 CREATE_PERSONAL_SPACE=true 时执行。
func (s *UserService) createPersonalSpace(ctx context.Context, username string, userID int64) {
	if s.settingSvc == nil {
		return
	}
	if !s.settingSvc.GetBool("CREATE_PERSONAL_SPACE", false) {
		return
	}

	// 防御性校验:username 作为路径段使用,必须符合统一白名单
	// (与注册/OAuth 建号的 validateUsername 规则一致)
	if !validateUsername(username) {
		logger.Warn("user: skip personal space for invalid username",
			zap.String("username", username))
		return
	}

	const homePath = "/home"

	// 确保 /home 根目录存在
	homeNode, err := s.nodeRepo.FindByPath(ctx, homePath)
	if err != nil {
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			logger.Warn("user: find /home failed", zap.Error(err))
			return
		}
		homeID, idErr := id.Next()
		if idErr != nil {
			logger.Warn("user: generate home node id failed", zap.Error(idErr))
			return
		}
		homeNode = &models.Node{
			ID:        homeID,
			Name:      "home",
			Path:      homePath,
			IsDir:     true,
			OwnerID:   userID,
			StorageID: s.defaultStorageID,
		}
		if err := s.nodeRepo.Create(ctx, homeNode); err != nil {
			if !isDuplicateKeyErr(err) {
				logger.Warn("user: create /home failed", zap.Error(err))
				return
			}
			// 并发创建撞 /home 唯一索引 → 重查并复用既有节点
			homeNode, err = s.nodeRepo.FindByPath(ctx, homePath)
			if err != nil {
				logger.Warn("user: re-find /home after conflict failed", zap.Error(err))
				return
			}
		}
	}

	// 创建 /home/<username>
	userPath := homePath + "/" + username

	// 幂等:个人空间已存在则直接复用既有节点,避免 WebDAV 每次请求都重复尝试建节点
	// (触发唯一键冲突告警)。仅首次(节点不存在)时执行完整建节点 + ACL + 桌面目录。
	if existing, ferr := s.nodeRepo.FindByPath(ctx, userPath); ferr == nil && existing != nil {
		return
	}

	newNodeID, err := id.Next()
	if err != nil {
		logger.Warn("user: generate node id failed", zap.Error(err))
		return
	}
	nodeID := newNodeID
	parentID := homeNode.ID
	userHome := &models.Node{
		ID:        nodeID,
		ParentID:  &parentID,
		Name:      username,
		Path:      userPath,
		IsDir:     true,
		OwnerID:   userID,
		StorageID: s.defaultStorageID,
	}
	if err := s.nodeRepo.Create(ctx, userHome); err != nil {
		if !isDuplicateKeyErr(err) {
			logger.Warn("user: create personal space failed",
				zap.String("path", userPath), zap.Error(err))
			return
		}
		// 竞态兜底:并发建号撞 /home/<username> 唯一索引(path 唯一),
		// 重查既有节点并继续完成 ACL 与桌面目录,不再静默失败。
		existing, ferr := s.nodeRepo.FindByPath(ctx, userPath)
		if ferr != nil {
			logger.Warn("user: re-find personal space after conflict failed",
				zap.String("path", userPath), zap.Error(ferr))
			return
		}
		logger.Info("user: personal space created concurrently, reusing existing node",
			zap.String("path", userPath))
		nodeID = existing.ID
	}

	// 设置 ACL: 用户拥有全部权限
	allPerms := int16(PermRead | PermWrite | PermDelete | PermShare | PermUpload | PermDownload)
	aclID, _ := id.Next()
	if err := s.aclRepo.SetUserACL(ctx, &models.ACLUser{
		ID:     aclID,
		NodeID: nodeID,
		UserID: userID,
		Perm:   allPerms,
	}); err != nil {
		if !isDuplicateKeyErr(err) {
			logger.Warn("user: set personal space ACL failed", zap.Error(err))
			return
		}
		// ACL 已存在(并发创建),视为成功
	}

	// 创建桌面子目录 /home/<username>/desktop（桌面页依赖此目录）
	desktopPath := userPath + "/desktop"
	desktopID, err := id.Next()
	if err != nil {
		logger.Warn("user: generate desktop node id failed", zap.Error(err))
		return
	}
	userHomeID := nodeID
	desktopNode := &models.Node{
		ID:        desktopID,
		ParentID:  &userHomeID,
		Name:      "desktop",
		Path:      desktopPath,
		IsDir:     true,
		OwnerID:   userID,
		StorageID: s.defaultStorageID,
	}
	if err := s.nodeRepo.Create(ctx, desktopNode); err != nil {
		if !isDuplicateKeyErr(err) {
			logger.Warn("user: create desktop dir failed",
				zap.String("path", desktopPath), zap.Error(err))
			return
		}
		// 桌面目录已存在(并发创建),视为成功
	}

	logger.Info("user: personal space created",
		zap.String("path", userPath),
		zap.Int64("user_id", userID))
}

// ============================================================================
// SettingChecker — 供 task 包避免循环导入的接口
// ============================================================================

// SettingChecker 是 SettingService 的最小子集,供 tasks 包注入。
// service.SettingService 实现此接口,避免 tasks → service 循环导入。
type SettingChecker interface {
	GetBool(key string, def bool) bool
}

// 确保 SettingService 满足 SettingChecker
var _ SettingChecker = (SettingService)(nil)
