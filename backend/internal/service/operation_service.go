// Package service 的文件操作服务。
//
// operation_service.go 实现:
//   - Rename: 重命名(事务更新 node + 子树 path 前缀)
//   - Copy:   复制(跨存储流式搬运 + 递归目录复制)
//   - Move:   移动(防循环校验 + 同存储 Move/跨存储 Copy+Delete)
//   - Delete: 软删除(进回收站,内容暂留)
//   - Zip:    压缩(遍历选中 → pkg/archive 流式打 zip)
//   - Unzip:  解压(防 zip slip)
//
// 所有操作必经 PermissionService 权限校验。
package service

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"go.uber.org/zap"
	"gorm.io/gorm"

	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/id"
	"scloud/internal/pkg/logger"
	pathpkg "scloud/internal/pkg/path"
	"scloud/internal/repository"
	"scloud/internal/storage"
)

// ============================================================================
// 扩展接口定义
// ============================================================================

// NodeOpRepo 是 OperationService 依赖的节点仓储接口。
type NodeOpRepo = repository.NodeRepositoryExt

// subtreeLister 可选接口:按路径前缀一次性拉取整棵子树(单条查询)。
// 由 repository.NodeRepositoryExt 的具体实现提供;不支持时调用方回退逐层查询。
type subtreeLister interface {
	// ListSubtreeByPath 返回 rootPath 子树下的所有子孙节点(不含 rootPath 自身)。
	ListSubtreeByPath(ctx context.Context, rootPath string) ([]*models.Node, error)
}

// ============================================================================
// OperationService — 文件操作服务
// ============================================================================

// TeamSpaceRootChecker 判断路径是否为团队空间根目录(受保护,不可删除/移动/重命名)。
// 窄接口:OperationService 不需要知道团队空间的全部,只要"这个路径是不是某个空间的根"。
// 由 DI 层(main.go)基于 TeamSpaceRepository 实现注入。
type TeamSpaceRootChecker interface {
	IsTeamSpaceRoot(ctx context.Context, path string) (bool, error)
}

// OperationService 提供复制/移动/重命名/删除/压缩等文件操作能力。
type OperationService struct {
	db                 *gorm.DB
	nodeRepo           NodeOpRepo
	permSvc            *PermissionService
	recycleRepo        repository.RecycleRepository
	userRepo           repository.UserRepository
	versionRepo        repository.VersionRepository
	storageMgr         storage.Manager
	defaultStorageID   string
	recycleTTL         time.Duration
	teamSpaceRootCheck TeamSpaceRootChecker // nil 时跳过团队空间根目录保护
	// settings 热更设置读取器(可为 nil)。非空时回收站保留天数以 sc_settings 的
	// RECYCLE_EXPIRE_DAYS 为准,recycleTTL 仅作兜底默认值。
	settings recycleTTLReader
}

// recycleTTLReader 读取整型热更设置(仅需要 GetInt,故不复用 hotsetting.Reader
// —— 后者只约定布尔键,扩展它会波及既有测试假实现)。
type recycleTTLReader interface {
	GetInt(key string, def int64) int64
}

// NewOperationService 创建 OperationService 实例。
func NewOperationService(
	db *gorm.DB,
	nodeRepo NodeOpRepo,
	permSvc *PermissionService,
	recycleRepo repository.RecycleRepository,
	userRepo repository.UserRepository,
	versionRepo repository.VersionRepository,
	storageMgr storage.Manager,
	defaultStorageID string,
	teamSpaceRootCheck TeamSpaceRootChecker,
) *OperationService {
	return &OperationService{
		db:                 db,
		nodeRepo:           nodeRepo,
		permSvc:            permSvc,
		recycleRepo:        recycleRepo,
		userRepo:           userRepo,
		versionRepo:        versionRepo,
		storageMgr:         storageMgr,
		defaultStorageID:   defaultStorageID,
		recycleTTL:         30 * 24 * time.Hour, // 回收站保留 30 天(可被 RECYCLE_EXPIRE_DAYS 覆盖)
		teamSpaceRootCheck: teamSpaceRootCheck,
	}
}

// SetSettingReader 注入热更设置读取器(由 main.go 用 settingService 注入)。
func (s *OperationService) SetSettingReader(r recycleTTLReader) {
	s.settings = r
}

// effectiveRecycleTTL 返回当前生效的回收站保留时长。
//
// 管理后台"回收站保留天"(RECYCLE_EXPIRE_DAYS)此前是个**死键**:schema 里有、
// 页面上能改,但全仓无任何读取方 —— 入回收站时 expire_at 恒按硬编码的 30 天算,
// 运营者把它改成 7 天毫无效果。这里让软删除真的按该设置计算过期时间。
// 配置缺失/非法(<=0)时回落到 recycleTTL 默认值,避免把记录写成"立即过期"。
func (s *OperationService) effectiveRecycleTTL() time.Duration {
	days := int64(s.recycleTTL / (24 * time.Hour))
	if s.settings != nil {
		if v := s.settings.GetInt("RECYCLE_EXPIRE_DAYS", days); v > 0 {
			days = v
		}
	}
	return time.Duration(days) * 24 * time.Hour
}

// ============================================================================
// Rename — 重命名
// ============================================================================

// Rename 重命名文件/目录(事务更新)。
func (s *OperationService) Rename(ctx context.Context, user *UserContext, oldPath string, newName string) (*models.Node, error) {
	oldPath = pathpkg.Normalize(oldPath)
	newName = strings.TrimSpace(newName)

	// 名称校验:统一走 pathpkg.ValidateName。
	//
	// 与 Mkdir 同源的问题:此前只拒 "/"、"\"、"."、".." 与空串,漏掉了 NUL 与
	// 控制字符。实测 rename 传 "a\u0000b" 返回 HTTP 500(PostgreSQL 拒绝 NUL),
	// 传 "a\rb"/"a\nb"/"a\tb" 则返回 200 并真的建出这类名字 —— 在 Windows/NTFS
	// 上无法落盘,后续下载与 WebDAV 同步全错乱。
	newName = pathpkg.ValidateName(newName)
	if newName == "" {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "名称非法")
	}

	// 保护系统配置文件夹:Rename 不得涉及 .SCloud-Config(含其子内容),
	// 否则可先改名移出保护范围再删除(与 Delete 的保护口径一致)。
	if containsConfigSegment(oldPath) || containsConfigSegment(pathpkg.Join(pathpkg.Dir(oldPath), newName)) {
		return nil, response.NewApiError(response.ErrCodeNoPermission, "系统配置文件夹不可重命名")
	}
	// 系统容器不可重命名:改 /home 的名字会让全部用户的 path 前缀被整体改写,
	// 家目录定位随之失效。
	if isSystemContainer(oldPath) {
		return nil, response.NewApiError(response.ErrCodeNoPermission, "系统目录不可重命名")
	}
	// 个人主目录根不可重命名:与 Delete 的守卫同源(见 deletePaths)。
	// /home/<username> 是"用户 → 个人空间"的唯一锚点(webdav 挂载、空间定位
	// 均按该路径查找),改名为 /home/<other> 后原用户再也找不到自己的空间,
	// 且可能与另一个真实用户名撞名。其下的文件/文件夹重命名不受影响。
	if isPersonalRoot(oldPath) {
		return nil, response.NewApiError(response.ErrCodeNoPermission, "个人主目录不可重命名")
	}
	// 团队空间根目录不可重命名:改名会让空间元信息里的 root_path 与目录脱节,
	// 且成员基于旧路径的 ACL 全部失位。
	if isRoot, err := s.isTeamSpaceRoot(ctx, oldPath); err != nil {
		return nil, fmt.Errorf("operation: check team space root failed: %w", err)
	} else if isRoot {
		return nil, response.NewApiError(response.ErrCodeNoPermission, "团队空间根目录不可重命名(请通过管理后台管理)")
	}

	// 权限校验
	if err := s.permSvc.Check(ctx, user, oldPath, PermWrite); err != nil {
		return nil, err
	}

	// 查找节点
	node, err := s.nodeRepo.FindByPath(ctx, oldPath)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrNotFound
		}
		return nil, fmt.Errorf("operation: Rename find node: %w", err)
	}

	// 团队空间边界:成员默认掩码含 Write 位,但不含"处置他人文件"语义 —— 普通
	// 成员不得重命名空间内他人上传的节点。admin、空间属主、节点属主不受此限。
	// 重命名不改变所在空间(仅改名称),故 dstPath 传空。
	if err := s.permSvc.CheckTeamSpaceContentBoundary(ctx, user, oldPath, "", node.OwnerID, TeamSpaceOpRename); err != nil {
		return nil, err
	}

	// 构造新路径
	parentPath := pathpkg.Dir(oldPath)
	newPath := pathpkg.Join(parentPath, newName)

	// 同名检查
	if newPath == oldPath {
		return node, nil
	}
	existing, err := s.nodeRepo.FindByPath(ctx, newPath)
	if err == nil && existing != nil {
		return nil, response.ErrAlreadyExists
	}
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, fmt.Errorf("operation: Rename check conflict: %w", err)
	}

	// 事务: 更新 node + 子树 path 前缀
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		txCtx := repository.WithTx(ctx, tx)

		oldName := node.Name
		node.Name = newName
		node.Path = newPath
		if err := s.nodeRepo.Update(txCtx, node); err != nil {
			return fmt.Errorf("update node: %w", err)
		}

		// 目录: 更新子树 path 前缀
		if node.IsDir {
			oldPrefix := pathpkg.Join(parentPath, oldName)
			newPrefix := pathpkg.Join(parentPath, newName)
			if err := s.nodeRepo.UpdatePathPrefix(txCtx, oldPrefix, newPrefix); err != nil {
				return fmt.Errorf("update children paths: %w", err)
			}
		}

		return nil
	})
	if err != nil {
		return nil, err
	}

	// 失效权限缓存
	s.permSvc.InvalidateCacheByPath(ctx, oldPath)
	s.permSvc.InvalidateCacheByPath(ctx, newPath)

	return node, nil
}

// ============================================================================
// Copy — 复制
// ============================================================================

// Copy 将多个源路径复制到目标目录。
func (s *OperationService) Copy(ctx context.Context, user *UserContext, srcPaths []string, dstPath string) error {
	dstPath = pathpkg.Normalize(dstPath)

	// 权限校验目标目录
	if err := s.permSvc.Check(ctx, user, dstPath, PermUpload); err != nil {
		return err
	}

	// 查找目标目录
	dstNode, err := s.nodeRepo.FindByPath(ctx, dstPath)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("operation: Copy find dst: %w", err)
	}
	if !dstNode.IsDir {
		return response.NewApiError(response.ErrCodeParamInvalid, "目标路径不是目录")
	}

	for _, srcPath := range srcPaths {
		srcPath = pathpkg.Normalize(srcPath)
		// 防止把目录复制到自身或其子目录内:否则 copyRecursive 会把刚建出的
		// 子节点当成源的子项继续递归,形成无限递归直至 500。
		if dstPath == srcPath || strings.HasPrefix(dstPath, srcPath+"/") {
			return response.NewApiError(response.ErrCodeParamInvalid, "不能将目录复制到自身或其子目录内")
		}
		if err := s.copyOne(ctx, user, srcPath, dstNode); err != nil {
			return err
		}
	}

	return nil
}

// copyOne 复制单个节点到目标目录。
func (s *OperationService) copyOne(ctx context.Context, user *UserContext, srcPath string, dstNode *models.Node) error {
	// 权限校验:源需要 Download 权限
	if err := s.permSvc.Check(ctx, user, srcPath, PermDownload); err != nil {
		return err
	}

	// 查找源节点
	srcNode, err := s.nodeRepo.FindByPath(ctx, srcPath)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("operation: Copy find src: %w", err)
	}

	// 团队空间边界:空间内子树复制到空间之外会把副本属主改写为自己(等同数据
	// 外带),普通成员禁止。空间内复制(目标仍在同一空间)放行;从个人空间
	// 复制进空间不受影响(本检查对源不在空间内直接放行)。
	if err := s.permSvc.CheckTeamSpaceContentBoundary(ctx, user, srcPath, dstNode.Path, srcNode.OwnerID, TeamSpaceOpCopy); err != nil {
		return err
	}

	// 构造新路径
	newPath := pathpkg.Join(dstNode.Path, srcNode.Name)

	// 同名冲突检查
	existing, err := s.nodeRepo.FindByPath(ctx, newPath)
	if err == nil && existing != nil {
		return response.ErrAlreadyExists
	}
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return fmt.Errorf("operation: Copy check conflict: %w", err)
	}

	// 递归复制
	return s.copyRecursive(ctx, user, srcNode, dstNode, newPath)
}

// copyRecursive 递归复制节点(目录递归,文件跨存储搬运)。
//
// 逐节点权限校验:ACL 只在目录上设置、子节点继承,深层目录可收窄外层授予;
// 只校验源根会让被深层收窄的子项被越权复制,且复制后 OwnerID 变为自己,
// 越权访问被固化为自有副本。语义与 addToZip 一致:任一节点无权限即整体失败。
func (s *OperationService) copyRecursive(ctx context.Context, user *UserContext, srcNode *models.Node, dstParent *models.Node, newPath string) error {
	if err := s.permSvc.Check(ctx, user, srcNode.Path, PermDownload); err != nil {
		return err
	}

	// 创建新节点
	newID, err := id.Next()
	if err != nil {
		return fmt.Errorf("operation: Copy generate id: %w", err)
	}

	if srcNode.IsDir {
		// 目录:创建新目录节点
		newNode := &models.Node{
			ID:        newID,
			Name:      srcNode.Name,
			Path:      newPath,
			IsDir:     true,
			ParentID:  &dstParent.ID,
			OwnerID:   user.UserID,
			StorageID: dstParent.StorageID,
		}
		if err := s.nodeRepo.Create(ctx, newNode); err != nil {
			return fmt.Errorf("operation: Copy create dir node: %w", err)
		}

		// 递归复制子节点(取全集:分页翻完 + 含隐藏文件,见 listAllChildren)
		children, err := s.listAllChildren(ctx, srcNode.ID)
		if err != nil {
			return fmt.Errorf("operation: Copy list children: %w", err)
		}
		for _, child := range children {
			childNewPath := pathpkg.Join(newPath, child.Name)
			if err := s.copyRecursive(ctx, user, child, newNode, childNewPath); err != nil {
				return err
			}
		}
	} else {
		// 文件:跨存储复制内容
		srcStorage, err := s.storageMgr.Get(srcNode.StorageID)
		if err != nil {
			return fmt.Errorf("operation: Copy src get: %w", err)
		}

		dstStorage, err := s.storageMgr.Get(dstParent.StorageID)
		if err != nil {
			return fmt.Errorf("operation: Copy dst get: %w", err)
		}

		// 复制 blob 内容。
		// 同存储复制:内容寻址(storage_path = blobPath(sha))下目标 blob 必然已存在,
		// 直接引用现有 storage_path,不做 Get+Put 覆盖(覆盖会短暂打断其他节点的读取,
		// 且对同一对象做无意义的字节搬运)。
		var newStoragePath *string
		if srcNode.StoragePath != nil {
			if srcNode.StorageID == dstParent.StorageID {
				p := *srcNode.StoragePath
				newStoragePath = &p
			} else {
				reader, _, err := srcStorage.Get(ctx, *srcNode.StoragePath)
				if err != nil {
					return fmt.Errorf("operation: Copy src read: %w", err)
				}
				defer reader.Close()

				dstPath := *srcNode.StoragePath
				if err := dstStorage.Put(ctx, dstPath, reader, srcNode.SizeBytes, ""); err != nil {
					return fmt.Errorf("operation: Copy dst put: %w", err)
				}
				newStoragePath = &dstPath
			}
		}

		newNode := &models.Node{
			ID:          newID,
			Name:        srcNode.Name,
			Path:        newPath,
			IsDir:       false,
			ParentID:    &dstParent.ID,
			OwnerID:     user.UserID,
			StorageID:   dstParent.StorageID,
			StoragePath: newStoragePath,
			SizeBytes:   srcNode.SizeBytes,
			SHA256:      srcNode.SHA256,
		}
		if srcNode.Mime != nil {
			newNode.Mime = srcNode.Mime
		}
		if srcNode.Ext != nil {
			newNode.Ext = srcNode.Ext
		}
		if err := s.nodeRepo.Create(ctx, newNode); err != nil {
			return fmt.Errorf("operation: Copy create file node: %w", err)
		}

		// 原子预扣配额:超配额时回滚刚创建的节点并返回错误。
		// 此前只 Increment 记账不校验,并发/超配额场景下配额会被击穿。
		quotaUser, qErr := s.userRepo.FindByID(ctx, user.UserID)
		if qErr != nil {
			_ = s.nodeRepo.HardDelete(ctx, newNode.ID)
			return fmt.Errorf("operation: Copy find user for quota: %w", qErr)
		}
		ok, qErr := s.userRepo.TryIncreaseUsedBytes(ctx, user.UserID, srcNode.SizeBytes, quotaUser.QuotaBytes)
		if qErr != nil || !ok {
			_ = s.nodeRepo.HardDelete(ctx, newNode.ID)
			return response.ErrQuotaExceeded
		}
	}

	return nil
}

// ============================================================================
// Move — 移动
// ============================================================================

// Move 将多个源路径移动到目标目录。
func (s *OperationService) Move(ctx context.Context, user *UserContext, srcPaths []string, dstPath string) error {
	dstPath = pathpkg.Normalize(dstPath)

	// 权限校验目标目录
	if err := s.permSvc.Check(ctx, user, dstPath, PermUpload); err != nil {
		return err
	}

	// 查找目标目录
	dstNode, err := s.nodeRepo.FindByPath(ctx, dstPath)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("operation: Move find dst: %w", err)
	}
	if !dstNode.IsDir {
		return response.NewApiError(response.ErrCodeParamInvalid, "目标路径不是目录")
	}

	for _, srcPath := range srcPaths {
		srcPath = pathpkg.Normalize(srcPath)
		if err := s.moveOne(ctx, user, srcPath, dstNode); err != nil {
			return err
		}
	}

	return nil
}

// moveOne 移动单个源节点到目标目录。
func (s *OperationService) moveOne(ctx context.Context, user *UserContext, srcPath string, dstNode *models.Node) error {
	// 防循环:目标不能是源自身或源子目录
	if srcPath == dstNode.Path || strings.HasPrefix(dstNode.Path, srcPath+"/") {
		return response.NewApiError(response.ErrCodeParamInvalid, "目标目录是源目录的子目录,无法移动")
	}

	// 保护系统配置文件夹:Move 不得涉及 .SCloud-Config(含其子内容),
	// 否则可先移动到保护范围外再删除(与 Delete 的保护口径一致)。
	if containsConfigSegment(srcPath) || containsConfigSegment(dstNode.Path) {
		return response.NewApiError(response.ErrCodeNoPermission, "系统配置文件夹不可移动")
	}
	// 系统容器不可作为移动源:移走 /home 会整体改写全部用户的 path 前缀。
	if isSystemContainer(srcPath) {
		return response.NewApiError(response.ErrCodeNoPermission, "系统目录不可移动")
	}
	// 个人主目录根不可作为移动源:与 Delete / Rename 的守卫同源。
	// 把 /home/<username> 移出 /home 后,该用户按原路径定位不到自己的空间,
	// 且移动会经 UpdatePathPrefix 改写整棵子树路径,恢复成本极高。
	if isPersonalRoot(srcPath) {
		return response.NewApiError(response.ErrCodeNoPermission, "个人主目录不可移动")
	}
	// 团队空间根目录不可作为移动源:移走会让空间元信息的 root_path 与目录脱节。
	if isRoot, err := s.isTeamSpaceRoot(ctx, srcPath); err != nil {
		return fmt.Errorf("operation: check team space root failed: %w", err)
	} else if isRoot {
		return response.NewApiError(response.ErrCodeNoPermission, "团队空间根目录不可移动(请通过管理后台管理)")
	}

	// 权限校验:源需要 Delete + Download 权限。
	// 只校验 Delete 会让"仅被授予删除位(无读/下载位)"的用户把文件移动到自己
	// 的空间:移动后该节点的最近 ACL 祖先变成攻击者家目录(对其全权限),
	// 原本读不到的内容被隐式提权为可读/可下载。Copy 同样要求 PermDownload,
	// 两者口径必须一致 —— 把内容带走属于读取行为。
	if err := s.permSvc.Check(ctx, user, srcPath, PermDelete|PermDownload); err != nil {
		return err
	}

	// 查找源节点
	srcNode, err := s.nodeRepo.FindByPath(ctx, srcPath)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("operation: Move find src: %w", err)
	}

	// 构造新路径
	newPath := pathpkg.Join(dstNode.Path, srcNode.Name)

	// 同名冲突检查
	if newPath != srcPath {
		existing, err := s.nodeRepo.FindByPath(ctx, newPath)
		if err == nil && existing != nil {
			return response.ErrAlreadyExists
		}
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return fmt.Errorf("operation: Move check conflict: %w", err)
		}
	}

	// 跨存储:先在事务外完成 blob 拷贝(避免网络 IO 持有 DB 事务锁),
	// 拷贝成功后才开事务更新元数据;提交后尽力删除源 blob。
	// 同存储移动:仅事务内更新元数据 + 路径前缀。
	oldPath := srcNode.Path
	oldParentID := srcNode.ParentID
	srcStorageID := srcNode.StorageID
	var oldStoragePathVal string
	if srcNode.StoragePath != nil {
		oldStoragePathVal = *srcNode.StoragePath
	}

	// 事务外的跨存储 blob 拷贝
	var dstStorage storage.Storage
	var newStoragePath string
	var blobCopied bool
	if !srcNode.IsDir && srcNode.StorageID != dstNode.StorageID && srcNode.StoragePath != nil {
		srcStorage, err := s.storageMgr.Get(srcNode.StorageID)
		if err != nil {
			return fmt.Errorf("move: get src storage: %w", err)
		}
		dstStorage, err = s.storageMgr.Get(dstNode.StorageID)
		if err != nil {
			return fmt.Errorf("move: get dst storage: %w", err)
		}
		// 目标 blob 路径保持一致(基于 SHA256 的内容寻址)
		newStoragePath = *srcNode.StoragePath
		reader, _, err := srcStorage.Get(ctx, *srcNode.StoragePath)
		if err != nil {
			return fmt.Errorf("move: read src blob: %w", err)
		}
		if err := dstStorage.Put(ctx, newStoragePath, reader, srcNode.SizeBytes, ""); err != nil {
			_ = reader.Close()
			return fmt.Errorf("move: copy blob to dst storage: %w", err)
		}
		_ = reader.Close()
		blobCopied = true
	}

	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		txCtx := repository.WithTx(ctx, tx)

		// 文件跨存储:切换节点的 storage 指向(内容已在事务外拷贝完成)
		if blobCopied {
			srcNode.StoragePath = &newStoragePath
			srcNode.StorageID = dstNode.StorageID
		}

		// 更新节点元数据
		srcNode.Path = newPath
		srcNode.ParentID = &dstNode.ID
		if err := s.nodeRepo.Update(txCtx, srcNode); err != nil {
			return fmt.Errorf("move: update node: %w", err)
		}

		// 目录:更新子树 path 前缀
		if srcNode.IsDir {
			if err := s.nodeRepo.UpdatePathPrefix(txCtx, oldPath, newPath); err != nil {
				return fmt.Errorf("move: update children paths: %w", err)
			}
		}

		return nil
	})
	if err != nil {
		// 事务失败:删除已拷贝到目标存储的 blob,避免留下无引用孤儿。
		if blobCopied {
			if delErr := dstStorage.Delete(ctx, newStoragePath); delErr != nil {
				logger.S().Warnw("move: rollback delete copied blob failed",
					"storage_path", newStoragePath, "err", delErr)
			}
		}
		return err
	}

	// 提交成功:尽力删除源存储中的旧 blob(引用计数归零才删,容忍失败)。
	// hash 去重下同一 storage_path 可能仍被其他节点/版本引用,删除是 best-effort,
	// 泄漏的 blob 交给 BlobGC 兜底。
	if blobCopied {
		go s.tryDeleteSourceBlob(context.Background(), srcStorageID, oldStoragePathVal)
	}

	// 失效权限缓存
	s.permSvc.InvalidateCacheByPath(ctx, oldPath)
	s.permSvc.InvalidateCacheByPath(ctx, newPath)
	_ = oldParentID

	return nil
}

// tryDeleteSourceBlob 尽力删除跨存储移动后源存储中的旧 blob。
// 引用计数口径:Unscoped 节点(含软删节点——回收站保留期内的节点仍引用其 blob,
// 默认 scope 会漏算导致误删) + 版本 + 回收站记录,归零才物理删除;
// 任何失败仅记录日志,不影响 Move 的成功语义(泄漏交给 BlobGC 兜底)。
func (s *OperationService) tryDeleteSourceBlob(ctx context.Context, storageID, storagePath string) {
	if storageID == "" || storagePath == "" {
		return
	}
	var nodeRefs, verRefs, recRefs int64
	if err := s.db.WithContext(ctx).Unscoped().Model(&models.Node{}).
		Where("storage_path = ? AND storage_id = ?", storagePath, storageID).
		Count(&nodeRefs).Error; err != nil {
		logger.S().Warnw("move: count source blob node refs failed, keep blob",
			"storage_id", storageID, "storage_path", storagePath, "err", err)
		return
	}
	if err := s.db.WithContext(ctx).Model(&models.NodeVersion{}).
		Where("storage_path = ?", storagePath).
		Count(&verRefs).Error; err != nil {
		logger.S().Warnw("move: count source blob version refs failed, keep blob",
			"storage_id", storageID, "storage_path", storagePath, "err", err)
		return
	}
	if err := s.db.WithContext(ctx).Model(&models.Recycle{}).
		Where("storage_path = ? AND storage_id = ?", storagePath, storageID).
		Count(&recRefs).Error; err != nil {
		logger.S().Warnw("move: count source blob recycle refs failed, keep blob",
			"storage_id", storageID, "storage_path", storagePath, "err", err)
		return
	}
	if nodeRefs > 0 || verRefs > 0 || recRefs > 0 {
		return
	}
	if st, err := s.storageMgr.Get(storageID); err == nil {
		if err := st.Delete(ctx, storagePath); err != nil {
			logger.S().Warnw("move: delete source blob failed (tolerated)",
				"storage_id", storageID, "storage_path", storagePath, "err", err)
		}
	}
}

// ============================================================================
// Delete — 软删除(进回收站)
// ============================================================================

// Delete 将多个路径的节点软删除(移入回收站)。
// 保护 .SCloud-Config 系统配置文件夹不可删除。
func (s *OperationService) Delete(ctx context.Context, user *UserContext, paths []string) error {
	return s.deletePaths(ctx, user, paths, false)
}

// RemoveSubtreeToTrash 以管理员身份把指定目录子树整体软删(进回收站),跳过团队空间根目录守卫。
//
// 供删除团队空间时清理其根目录使用:删除空间是显式管理动作,不该再被"根目录不可删"
// 拦一道;而子树里的文件属于各属主,软删进回收站保证可恢复(30 天),不会变成永久丢失。
// 目录本就不存在时视为无事可做(幂等),便于对旧数据 / 已被清理的空间重试。
func (s *OperationService) RemoveSubtreeToTrash(ctx context.Context, user *UserContext, path string) error {
	if _, err := s.nodeRepo.FindByPath(ctx, path); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil
		}
		return fmt.Errorf("operation: RemoveSubtreeToTrash find root: %w", err)
	}
	return s.deletePaths(ctx, user, []string{path}, true)
}

// deletePaths 逐路径软删除。skipRootGuard 为 true 时跳过团队空间根目录守卫
// (仅供删除空间本身时清理其根目录的内部路径使用)。
func (s *OperationService) deletePaths(ctx context.Context, user *UserContext, paths []string, skipRootGuard bool) error {
	for _, p := range paths {
		p = pathpkg.Normalize(p)
		// 保护用户配置文件夹 .SCloud-Config 不可删除:
		// 只要路径中任一段为 .SCloud-Config,即拒绝(覆盖 /home/x/.SCloud-Config
		// 及其任意深度子路径),而非仅匹配第一级。
		if containsConfigSegment(p) {
			return response.NewApiError(response.ErrCodeNoPermission, "系统配置文件夹不可删除")
		}
		// 系统容器(/、/home、/shared、/trash)不可删除:其属主是首个建号用户,
		// 递归删除会波及其下所有用户的数据。
		if isSystemContainer(p) {
			return response.NewApiError(response.ErrCodeNoPermission, "系统目录不可删除")
		}
		// 个人主目录根不可删除:属主即本人,权限模型放行 PermDelete,但删除整个
		// 个人空间会导致用户全部数据丢失(虽可回收站恢复,仍应避免)。仅拦 /home/<user>
		// 单层,其下的文件/文件夹删除不受影响。
		if isPersonalRoot(p) {
			return response.NewApiError(response.ErrCodeNoPermission, "个人主目录不可删除")
		}
		// 团队空间根目录不可删除:即便被授予 Delete 的成员也不能把整个空间连根拔起
		// (空间根目录的属主是创建者,成员删除它等于毁掉全体成员的内容)。目录本身
		// 仍可清空/删内容,空间删除走管理后台。
		if !skipRootGuard {
			if isRoot, err := s.isTeamSpaceRoot(ctx, p); err != nil {
				return fmt.Errorf("operation: check team space root failed: %w", err)
			} else if isRoot {
				return response.NewApiError(response.ErrCodeNoPermission, "团队空间根目录不可删除(请通过管理后台管理)")
			}
		}
		if err := s.deleteOne(ctx, user, p); err != nil {
			return err
		}
	}
	return nil
}

// deleteOne 软删除单个节点。
func (s *OperationService) deleteOne(ctx context.Context, user *UserContext, nodePath string) error {
	// 权限校验
	if err := s.permSvc.Check(ctx, user, nodePath, PermDelete); err != nil {
		return err
	}

	// 查找节点
	node, err := s.nodeRepo.FindByPath(ctx, nodePath)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("operation: Delete find node: %w", err)
	}

	// 事务:创建回收站记录(含子树) + 删除节点
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		txCtx := repository.WithTx(ctx, tx)

		// 递归收集所有子节点(目录需要递归删除子树)
		allNodes := []*models.Node{node}
		if node.IsDir {
			childNodes, err := s.collectSubtreeNodes(txCtx, node)
			if err != nil {
				return fmt.Errorf("collect subtree: %w", err)
			}
			allNodes = append(allNodes, childNodes...)
		}

		// 为所有节点创建回收站记录(保留快照以支持子树还原)
		expireAt := time.Now().Add(s.effectiveRecycleTTL())
		for _, n := range allNodes {
			recycleID, err := id.Next()
			if err != nil {
				return fmt.Errorf("generate recycle id: %w", err)
			}
			recycle := &models.Recycle{
				ID:          recycleID,
				NodeID:      n.ID,
				Path:        n.Path,
				DeletedBy:   user.UserID,
				ExpireAt:    &expireAt,
				Name:        n.Name,
				IsDir:       n.IsDir,
				SizeBytes:   n.SizeBytes,
				SHA256:      n.SHA256,
				StoragePath: n.StoragePath,
				StorageID:   n.StorageID,
				Mime:        n.Mime,
				Ext:         n.Ext,
				OwnerID:     n.OwnerID,
				ParentID:    n.ParentID,
			}
			if err := s.recycleRepo.Create(txCtx, recycle); err != nil {
				return fmt.Errorf("create recycle record for node %d: %w", n.ID, err)
			}
		}

		// 批量删除节点(含子树)
		nodeIDs := make([]int64, len(allNodes))
		for i, n := range allNodes {
			nodeIDs[i] = n.ID
		}
		if err := s.nodeRepo.BatchDelete(txCtx, nodeIDs); err != nil {
			return fmt.Errorf("delete nodes: %w", err)
		}

		return nil
	})
	if err != nil {
		return err
	}

	// 失效权限缓存
	s.permSvc.InvalidateCacheByPath(ctx, nodePath)

	return nil
}

// collectSubtreeNodes 收集指定目录下的所有子孙节点。
// 优先一次性按路径前缀拉取整棵子树(单条查询),消除逐层 FindByParent
// 产生的 Count+Select N+1;底层仓储不支持该扩展时回退到递归实现。
func (s *OperationService) collectSubtreeNodes(ctx context.Context, node *models.Node) ([]*models.Node, error) {
	if sl, ok := s.nodeRepo.(subtreeLister); ok {
		nodes, err := sl.ListSubtreeByPath(ctx, node.Path)
		if err != nil {
			return nil, err
		}
		return nodes, nil
	}
	return s.collectSubtreeNodesRecursive(ctx, node.ID)
}

// collectSubtreeNodesRecursive 回退实现:逐层分页递归收集子孙节点。
func (s *OperationService) collectSubtreeNodesRecursive(ctx context.Context, dirID int64) ([]*models.Node, error) {
	// 同样取全集:漏掉子节点会让删除/回收站快照少写记录,
	// 留下不进回收站、也无从清理的软删节点。
	children, err := s.listAllChildren(ctx, dirID)
	if err != nil {
		return nil, err
	}
	var result []*models.Node
	for _, child := range children {
		result = append(result, child)
		if child.IsDir {
			grand, err := s.collectSubtreeNodesRecursive(ctx, child.ID)
			if err != nil {
				return nil, err
			}
			result = append(result, grand...)
		}
	}
	return result, nil
}

// childBatchSize listAllChildren 单批读取的直接子节点数量。
const childBatchSize = 500

// listAllChildren 返回 parentID 下的全部直接子节点。
//
// 不能直接沿用一次 FindByParent 的默认分批,否则会有两项静默丢失 ——
//   - 分页:只取第一页,子节点数超过批次时余下的被丢弃,调用方拿到残缺集合却不报错;
//   - 隐藏过滤:ShowHidden=false 时会剔除以 "." 开头的条目,而用户配置目录
//     .SCloud-Config 正是点开头,复制/打包会永远漏掉它。
//
// 复制、打包、子树收集都是数据保真操作:宁可多查几页,也不能静默少文件或少目录。
func (s *OperationService) listAllChildren(ctx context.Context, parentID int64) ([]*models.Node, error) {
	var all []*models.Node
	for page := 1; ; page++ {
		children, total, err := s.nodeRepo.FindByParent(ctx, &parentID, repository.ListOptions{
			Page:       page,
			PageSize:   childBatchSize,
			ShowHidden: true,
		})
		if err != nil {
			return nil, err
		}
		all = append(all, children...)
		if int64(len(all)) >= total || len(children) < childBatchSize {
			return all, nil
		}
	}
}

// containsConfigSegment 判断路径中是否包含 .SCloud-Config 路径段。
// 用于保护系统配置文件夹(含其任意深度子路径)不被删除。
func containsConfigSegment(p string) bool {
	for _, seg := range strings.Split(p, "/") {
		if seg == ".SCloud-Config" {
			return true
		}
	}
	return false
}

// systemContainers 是不允许被删除 / 重命名 / 移动的顶层系统容器。
//
// 为什么需要这层保护:
//   - 这些容器节点的 OwnerID 是"第一个触发创建的用户",而非系统本身
//     (见 user_service.ensureUserResources:/home 以当次建号的 userID 落库);
//   - PermissionService 对节点 owner 直接放行全部权限位,于是该用户在
//     /home 上拥有 PermDelete / PermWrite;
//   - 而 Delete 是递归的(collectSubtreeNodes),删掉 /home 会连同全部
//     用户的家目录一起软删除;/trash、/shared 同理属于跨用户共享容器。
//
// 与 .SCloud-Config 保护同一思路,区别只是保护对象为顶层容器而非用户配置目录。
// 注意:这是纵深防御而非权限模型修复 —— 根治需要引入"系统所有"节点概念。
var systemContainers = map[string]bool{
	"/":       true,
	"/home":   true,
	"/shared": true,
	"/trash":  true,
}

// isSystemContainer 判断路径是否为受保护的顶层系统容器(要求已规范化)。
func isSystemContainer(p string) bool {
	return systemContainers[p]
}

// isPersonalRoot 判断路径是否为某用户的个人主目录根(/home/<username>)。
// 仅匹配单层(如 /home/alice),不匹配 /home 本身(已由 isSystemContainer 守护)
// 也不匹配其下的文件/文件夹。用于禁止删除整个个人空间。
func isPersonalRoot(p string) bool {
	rest, ok := strings.CutPrefix(p, "/home/")
	if !ok {
		return false
	}
	return rest != "" && !strings.Contains(rest, "/")
}

// isTeamSpaceRootShape 预筛:团队空间根目录恒为 /shared/<name> 形态。
// 绝大多数文件操作发生在更深的路径,先按字符串排除,避免给每次删除/移动/重命名
// 都付一次 DB 查询的代价。
func isTeamSpaceRootShape(p string) bool {
	rest, ok := strings.CutPrefix(p, "/shared/")
	if !ok {
		return false
	}
	return rest != "" && !strings.Contains(rest, "/")
}

// isTeamSpaceRoot 查询路径是否为团队空间根目录。
//
// 检查失败按"受保护"处理(fail-closed):保护性守卫查不清宁可拦下,也不能放行一个
// 本应被保护的破坏性操作。nil checker 或非 /shared/<name> 形态时直接放行(false)。
func (s *OperationService) isTeamSpaceRoot(ctx context.Context, p string) (bool, error) {
	if s.teamSpaceRootCheck == nil || !isTeamSpaceRootShape(p) {
		return false, nil
	}
	return s.teamSpaceRootCheck.IsTeamSpaceRoot(ctx, p)
}

// ============================================================================
// Zip — 压缩
// ============================================================================

// Zip 将多个路径压缩为单个 zip 文件。
func (s *OperationService) Zip(ctx context.Context, user *UserContext, srcPaths []string, dstName string) (*models.Node, error) {
	// 确定目标路径
	parentPath := pathpkg.Dir(pathpkg.Normalize(srcPaths[0]))
	parentPath = pathpkg.Normalize(parentPath)

	// 目标文件名安全校验:必须是纯文件名(与 Rename/Mkdir 的校验口径一致)。
	// 此前未校验分隔符,`dstName="../../x"` 会被 pathpkg.Join 规范化到父目录之外,
	// 从而在「无 Upload 权限的目录路径」上创建节点(Path 与 ParentID 不一致,
	// 还可能与他人文件形成同路径双记录互相遮蔽)。
	dstName = strings.TrimSpace(dstName)
	if dstName == "" || dstName == "." || dstName == ".." || strings.ContainsAny(dstName, `/\`) {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "压缩包名称不能包含路径分隔符")
	}
	// 统一补 .zip 后缀:同名冲突检查必须用最终名称,否则会出现
	// "检查 a 通过、实际写入 a.zip"的绕过,最终以唯一约束报 500 而非 409。
	zipName := dstName
	if !strings.HasSuffix(zipName, ".zip") {
		zipName += ".zip"
	}

	// 权限校验:需要在父目录有 Upload 权限
	if err := s.permSvc.Check(ctx, user, parentPath, PermUpload); err != nil {
		return nil, err
	}

	// 查找父目录
	parentNode, err := s.nodeRepo.FindByPath(ctx, parentPath)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrNotFound
		}
		return nil, fmt.Errorf("operation: Zip find parent: %w", err)
	}

	// 同名冲突检查(使用补全后缀后的最终名称)
	dstPath := pathpkg.Join(parentPath, zipName)
	existing, err := s.nodeRepo.FindByPath(ctx, dstPath)
	if err == nil && existing != nil {
		return nil, response.ErrAlreadyExists
	}
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, fmt.Errorf("operation: Zip check conflict: %w", err)
	}

	// 创建 zip 到临时文件(流式,避免整个压缩包驻留内存)。
	tmp, err := os.CreateTemp("", "scloud-zip-*.zip")
	if err != nil {
		return nil, fmt.Errorf("operation: Zip create temp: %w", err)
	}
	tmpName := tmp.Name()
	defer func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}()

	// 边写 zip 边增量计算 SHA256,压缩完成后无需再全量读取一遍。
	hasher := sha256.New()
	zw := zip.NewWriter(io.MultiWriter(tmp, hasher))

	for _, srcPath := range srcPaths {
		srcPath = pathpkg.Normalize(srcPath)
		if err := s.addToZip(ctx, user, srcPath, "", zw); err != nil {
			return nil, err
		}
	}

	if err := zw.Close(); err != nil {
		return nil, fmt.Errorf("operation: Zip close writer: %w", err)
	}

	// zipName / dstPath 已在函数开头按最终名称确定,此处不再重算。

	// 取得临时文件大小并回绕到起点,供存储后端按已知长度流式读取。
	zipSize, err := tmp.Seek(0, io.SeekEnd)
	if err != nil {
		return nil, fmt.Errorf("operation: Zip seek temp: %w", err)
	}
	if _, err := tmp.Seek(0, io.SeekStart); err != nil {
		return nil, fmt.Errorf("operation: Zip rewind temp: %w", err)
	}

	dstStorage, err := s.storageMgr.Get(parentNode.StorageID)
	if err != nil {
		return nil, fmt.Errorf("operation: Zip get dst storage: %w", err)
	}
	storagePath := fmt.Sprintf("%d/%s", time.Now().UnixNano(), zipName)
	if err := dstStorage.Put(ctx, storagePath, tmp, zipSize, "application/zip"); err != nil {
		return nil, fmt.Errorf("operation: Zip put: %w", err)
	}

	shaStr := hex.EncodeToString(hasher.Sum(nil))

	// 创建节点
	newID, err := id.Next()
	if err != nil {
		return nil, fmt.Errorf("operation: Zip generate id: %w", err)
	}

	mime := "application/zip"
	ext := ".zip"
	zipNode := &models.Node{
		ID:          newID,
		Name:        zipName,
		Path:        dstPath,
		IsDir:       false,
		ParentID:    &parentNode.ID,
		OwnerID:     user.UserID,
		StorageID:   parentNode.StorageID,
		StoragePath: &storagePath,
		SizeBytes:   zipSize,
		SHA256:      &shaStr,
		Mime:        &mime,
		Ext:         &ext,
	}
	if err := s.nodeRepo.Create(ctx, zipNode); err != nil {
		return nil, fmt.Errorf("operation: Zip create node: %w", err)
	}

	// 原子预扣配额:超配额时回滚 zip 节点与 blob 并返回错误。
	// 此前只 Increment 记账不校验。
	quotaUser, qErr := s.userRepo.FindByID(ctx, user.UserID)
	if qErr != nil {
		_ = s.nodeRepo.HardDelete(ctx, zipNode.ID)
		return nil, fmt.Errorf("operation: Zip find user for quota: %w", qErr)
	}
	ok, qErr := s.userRepo.TryIncreaseUsedBytes(ctx, user.UserID, zipNode.SizeBytes, quotaUser.QuotaBytes)
	if qErr != nil || !ok {
		_ = s.nodeRepo.HardDelete(ctx, zipNode.ID)
		if st, stErr := s.storageMgr.Get(parentNode.StorageID); stErr == nil {
			_ = st.Delete(ctx, storagePath)
		}
		return nil, response.ErrQuotaExceeded
	}

	return zipNode, nil
}

// addToZip 递归将节点添加到 zip writer。
func (s *OperationService) addToZip(ctx context.Context, user *UserContext, nodePath string, zipBase string, zw *zip.Writer) error {
	// 权限校验
	if err := s.permSvc.Check(ctx, user, nodePath, PermDownload); err != nil {
		return err
	}

	node, err := s.nodeRepo.FindByPath(ctx, nodePath)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("operation: Zip find src: %w", err)
	}

	if node.IsDir {
		// 目录:递归子节点(取全集:分页翻完 + 含隐藏文件,见 listAllChildren)
		children, err := s.listAllChildren(ctx, node.ID)
		if err != nil {
			return fmt.Errorf("collect zip children: %w", err)
		}
		for _, child := range children {
			childZipPath := pathpkg.Join(zipBase, child.Name)
			if child.IsDir {
				// 子目录:以其相对路径为前缀继续递归,保留目录层级
				if err := s.addToZip(ctx, user, child.Path, childZipPath, zw); err != nil {
					return err
				}
			} else {
				// 子文件:条目名 = Join(zipBase, child.Name) = childZipPath;
				// 直接以父级 zipBase 传入,避免文件分支再叠加一次 child.Name
				// 造成 "f1.txt/f1.txt" 双重嵌套(defect)。
				if err := s.addToZip(ctx, user, child.Path, zipBase, zw); err != nil {
					return err
				}
			}
		}
	} else {
		// 文件:读取内容写入 zip
		if node.StoragePath == nil {
			return nil
		}
		st, err := s.storageMgr.Get(node.StorageID)
		if err != nil {
			return fmt.Errorf("operation: Zip get storage: %w", err)
		}
		rc, _, err := st.Get(ctx, *node.StoragePath)
		if err != nil {
			return fmt.Errorf("operation: Zip read content: %w", err)
		}
		defer rc.Close()

		w, err := zw.Create(pathpkg.Join(zipBase, node.Name))
		if err != nil {
			return fmt.Errorf("operation: Zip create entry %s: %w", node.Name, err)
		}
		if _, err := io.Copy(w, rc); err != nil {
			return fmt.Errorf("operation: Zip copy content: %w", err)
		}
	}

	return nil
}

// ============================================================================
// Unzip — 解压
// ============================================================================

// 在线解压的资源上限(压缩炸弹 / 资源耗尽防护)。
//
// 这些上限与配额是**互补**的两道闸门:配额约束"磁盘归属与总量",
// 上限约束"单次请求能把资源放大到什么程度"。缺了后者,攻击者只要拿到
// 一个大配额账号(或管理员账号)就能用几十 KB 的请求换来数 GB 的写入。
const (
	// maxUnzipEntries 单压缩包允许的最大条目数(含目录条目)。
	maxUnzipEntries = 10000
	// maxUnzipTotalBytes 单压缩包允许的解压总量上限(2 GiB)。
	maxUnzipTotalBytes = 2 << 30
	// maxUnzipEntryBytes 单条目解压后大小上限(1 GiB)。
	maxUnzipEntryBytes = 1 << 30
	// maxUnzipRatio 允许的最大压缩比(解压总量 / 压缩包体积)。
	// 常见归档的实际压缩比多在 2:1 ~ 20:1;deflate 对零字节可到 1000:1 以上。
	maxUnzipRatio = 200
)

// Unzip 解压 zip 文件到指定目录(空则解压到 zip 文件所在目录)。
func (s *OperationService) Unzip(ctx context.Context, user *UserContext, zipPath string, dstPath string) error {
	zipPath = pathpkg.Normalize(zipPath)

	// 权限校验
	if err := s.permSvc.Check(ctx, user, zipPath, PermDownload); err != nil {
		return err
	}

	// 查找 zip 节点
	zipNode, err := s.nodeRepo.FindByPath(ctx, zipPath)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("operation: Unzip find zip: %w", err)
	}

	if zipNode.IsDir {
		return response.NewApiError(response.ErrCodeParamInvalid, "不是文件")
	}
	if zipNode.StoragePath == nil {
		return response.NewApiError(response.ErrCodeParamInvalid, "存储路径为空")
	}

	// 目标目录:dstPath 为空时默认为 zip 文件所在目录
	if dstPath == "" {
		dstPath = pathpkg.Dir(zipPath)
	}
	dstPath = pathpkg.Normalize(dstPath)
	if err := s.permSvc.Check(ctx, user, dstPath, PermUpload); err != nil {
		return err
	}
	dstNode, err := s.nodeRepo.FindByPath(ctx, dstPath)
	if err != nil {
		return fmt.Errorf("operation: Unzip find dst: %w", err)
	}

	// 获取存储
	st, err := s.storageMgr.Get(zipNode.StorageID)
	if err != nil {
		return fmt.Errorf("operation: Unzip get storage: %w", err)
	}
	srcReader, _, err := st.Get(ctx, *zipNode.StoragePath)
	if err != nil {
		return fmt.Errorf("operation: Unzip read zip: %w", err)
	}

	// zip 的中央目录位于文件尾部,必须支持随机访问;存储流通常不可 seek。
	// 先流式落临时文件,再交给 zip.NewReader(基于 *os.File 的 ReaderAt),
	// 避免 io.ReadAll 把整个 zip 驻留内存。
	tmpZip, err := os.CreateTemp("", "scloud-unzip-*.zip")
	if err != nil {
		_ = srcReader.Close()
		return fmt.Errorf("operation: Unzip create temp: %w", err)
	}
	tmpZipName := tmpZip.Name()
	defer func() {
		_ = tmpZip.Close()
		_ = os.Remove(tmpZipName)
	}()

	if _, err := io.Copy(tmpZip, srcReader); err != nil {
		_ = srcReader.Close()
		return fmt.Errorf("operation: Unzip spool zip: %w", err)
	}
	_ = srcReader.Close()

	zipSize, err := tmpZip.Seek(0, io.SeekEnd)
	if err != nil {
		return fmt.Errorf("operation: Unzip seek temp: %w", err)
	}
	if _, err := tmpZip.Seek(0, io.SeekStart); err != nil {
		return fmt.Errorf("operation: Unzip rewind temp: %w", err)
	}

	zipReader, err := zip.NewReader(tmpZip, zipSize)
	if err != nil {
		// 非压缩文件 / 损坏的 zip:返回参数错误(4xx)而非内部 500。
		return response.NewApiError(response.ErrCodeParamInvalid, "不是有效的压缩文件")
	}

	// ---- 解压资源上限(压缩炸弹防护)----
	//
	// 配额只约束"总量不超额",挡不住"小包放大成大文件"的瞬时冲击:
	// 实测 40KB 的 deflate 包可展开成 40MB 并在 48ms 内落盘;配额越大的账号
	// 放大倍率越可怕。故在预扣配额**之前**先做资源校验,超限请求不动配额账。
	if len(zipReader.File) > maxUnzipEntries {
		return response.NewApiError(response.ErrCodeParamInvalid,
			fmt.Sprintf("压缩包条目过多(%d 条,上限 %d 条)", len(zipReader.File), maxUnzipEntries))
	}
	var declaredTotal int64
	for _, f := range zipReader.File {
		if f.FileInfo().IsDir() {
			continue
		}
		if int64(f.UncompressedSize64) > maxUnzipEntryBytes {
			return response.NewApiError(response.ErrCodeParamInvalid,
				fmt.Sprintf("单个条目解压后过大(上限 %d 字节)", maxUnzipEntryBytes))
		}
		declaredTotal += int64(f.UncompressedSize64)
	}
	if declaredTotal > maxUnzipTotalBytes {
		return response.NewApiError(response.ErrCodeParamInvalid,
			fmt.Sprintf("解压后总量过大(上限 %d 字节)", maxUnzipTotalBytes))
	}
	if zipSize > 0 && declaredTotal > zipSize*maxUnzipRatio {
		return response.NewApiError(response.ErrCodeParamInvalid,
			fmt.Sprintf("压缩比过高(%d:1,上限 %d:1),疑似压缩炸弹", declaredTotal/zipSize, maxUnzipRatio))
	}

	dstStorage, err := s.storageMgr.Get(dstNode.StorageID)
	if err != nil {
		return fmt.Errorf("operation: Unzip get dst storage: %w", err)
	}

	// 目录树构建:维护 path→node 映射,每个条目按其父目录路径逐级 GetOrCreate,
	// 不依赖 zip 条目顺序(zip 中目录条目可能出现在其子文件之后,甚至完全缺失)。
	dirNodes := map[string]*models.Node{dstPath: dstNode}

	// getOrCreateDir 确保虚拟路径 dirPath(必须位于 dstPath 之下)存在目录节点:
	// 先查本轮已建缓存,再查 DB,最后沿父链逐级创建。
	var getOrCreateDir func(dirPath string) (*models.Node, error)
	getOrCreateDir = func(dirPath string) (*models.Node, error) {
		if n, ok := dirNodes[dirPath]; ok {
			return n, nil
		}
		parentPath := pathpkg.Dir(dirPath)
		if parentPath != dstPath && !strings.HasPrefix(parentPath, dstPath+"/") {
			return nil, fmt.Errorf("operation: Unzip path %s escapes dst %s", dirPath, dstPath)
		}
		parent, err := getOrCreateDir(parentPath)
		if err != nil {
			return nil, err
		}
		// DB 已存在同名目录(如同名 zip 内目录重复出现),直接复用。
		existing, err := s.nodeRepo.FindByPath(ctx, dirPath)
		if err == nil && existing != nil && existing.IsDir {
			dirNodes[dirPath] = existing
			return existing, nil
		}
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, fmt.Errorf("operation: Unzip find dir %s: %w", dirPath, err)
		}
		dirID, err := id.Next()
		if err != nil {
			return nil, fmt.Errorf("generate dir id: %w", err)
		}
		parentID := parent.ID
		dirNode := &models.Node{
			ID:        dirID,
			Name:      pathpkg.Base(dirPath),
			Path:      dirPath,
			IsDir:     true,
			ParentID:  &parentID,
			OwnerID:   user.UserID,
			StorageID: dstNode.StorageID,
		}
		if err := s.nodeRepo.Create(ctx, dirNode); err != nil {
			return nil, fmt.Errorf("create dir node %s: %w", dirPath, err)
		}
		dirNodes[dirPath] = dirNode
		return dirNode, nil
	}

	// 解压前按 zip 中央目录声明的解压总量原子预扣配额:
	//   1. 此前逐条目 Increment 只记账不校验,并发/超配额会被击穿;
	//   2. 解压总量受配额约束,顺带缓解 zip bomb 灌满存储。
	// 失败直接返回配额错误,不产生任何节点。
	// declaredTotal 在上面的资源校验中已算好(条目数/单条/总量/压缩比)。
	totalUncompressed := declaredTotal
	quotaUser, qErr := s.userRepo.FindByID(ctx, user.UserID)
	if qErr != nil {
		return fmt.Errorf("operation: Unzip find user for quota: %w", qErr)
	}
	ok, qErr := s.userRepo.TryIncreaseUsedBytes(ctx, user.UserID, totalUncompressed, quotaUser.QuotaBytes)
	if qErr != nil {
		return fmt.Errorf("operation: Unzip quota: %w", qErr)
	}
	if !ok {
		return response.ErrQuotaExceeded
	}
	// 已预扣全部解压量,条目级 Increment 不再需要。
	// 解压中途失败时,返还尚未成功解压部分的预扣配额(含被跳过的条目):
	// 每个文件条目在"确定解压"后扣减,defer 对剩余部分统一返还。
	// 解压中途失败时,结算尚未成功解压部分的预扣配额(含被跳过的条目):
	// 每个文件条目在"确定解压"后核销,defer 对余额统一处理。
	// 判"不等于 0"而非"大于 0":当实际写入量大于 zip 声明量时余额会变负,
	// 此时需要反向补扣,否则 used_bytes 会低于各节点大小之和。
	uncompressedRemaining := totalUncompressed
	defer func() {
		if uncompressedRemaining != 0 {
			_ = s.userRepo.IncrementUsedBytes(ctx, user.UserID, -uncompressedRemaining)
		}
	}()

	// 被安全策略拒绝的条目(zip slip 等)。
	//
	// 此前这些条目是**静默丢弃**的:用户的压缩包里有内容没解出来,界面却只显示
	// "解压成功",既无从察觉也不知少了什么。这里记录下来—— 部分被拒时打 WARN
	// 便于排障;若**全部**条目都被拒(一个都没解出来),则直接返回明确的错误,
	// 而不是让用户以为解压成功。
	var rejected []string
	extracted := 0

	for _, file := range zipReader.File {
		// 防 zip slip
		cleanName := file.Name
		if strings.Contains(cleanName, "..") {
			if !file.FileInfo().IsDir() {
				uncompressedRemaining -= int64(file.UncompressedSize64)
			}
			rejected = append(rejected, cleanName)
			continue
		}
		cleanName = strings.ReplaceAll(cleanName, "\\", "/")

		// 条目名逐段过统一名称校验(R7 P1-3 的 ValidateName)。
		//
		// unzip 是名称校验漏掉的第 4 个入口(前三个:mkdir/rename/upload):
		// 只查 ".." 与前缀逃逸挡不住 NUL / 控制字符条目名 —— Windows 下
		// 直接以 500 暴露(本地存储层 invalid argument),Linux 下会建出
		// 带控制字符的节点名(下载与 WebDAV 同步全错乱)。这里按段校验,
		// 空段(zip 目录条目末尾的 "/"、路径中的 "//")跳过。
		if !validZipEntryName(cleanName) {
			if !file.FileInfo().IsDir() {
				uncompressedRemaining -= int64(file.UncompressedSize64)
			}
			rejected = append(rejected, file.Name)
			continue
		}

		entryPath := pathpkg.Join(dstPath, cleanName)
		entryPath = pathpkg.Normalize(entryPath)

		// 安全校验
		if entryPath != dstPath && !strings.HasPrefix(entryPath, dstPath+"/") {
			if !file.FileInfo().IsDir() {
				uncompressedRemaining -= int64(file.UncompressedSize64)
			}
			rejected = append(rejected, file.Name)
			continue
		}

		if file.FileInfo().IsDir() {
			// 目录条目:直接按路径创建(幂等)
			if _, err := getOrCreateDir(entryPath); err != nil {
				return err
			}
		} else {
			// 文件条目:按路径定位父目录(不依赖条目顺序)
			parent, err := getOrCreateDir(pathpkg.Dir(entryPath))
			if err != nil {
				return err
			}
			// zip 内同名目录条目与文件条目并存时,文件优先(目录节点已建)
			if existing, findErr := s.nodeRepo.FindByPath(ctx, entryPath); findErr == nil && existing != nil {
				uncompressedRemaining -= int64(file.UncompressedSize64)
				continue
			}
			fileID, err := id.Next()
			if err != nil {
				return fmt.Errorf("generate file id: %w", err)
			}
			rc, err := file.Open()
			if err != nil {
				return fmt.Errorf("open zip entry: %w", err)
			}
			// 逐条目流式解包:边 Put 边增量计算 SHA256,不再整条读入内存。
			//
			// zip 中央目录里的 UncompressedSize64 由打包方填写,不可信:谎报会被用来
			// ① 让配额预扣额度与真实占用脱节;② 污染落地节点的 SizeBytes。
			// 因此 Put 沿用声明值(部分存储驱动需要 Content-Length),
			// 而配额与节点大小一律以实际读出的字节数为准。
			declaredSize := int64(file.UncompressedSize64)
			// 存储 key 用净化后的条目名(path.Base):zip 条目名允许出现绝对
			// 路径等形态,直接拼接会生成 `<nanos>//etc/passwd` 这类语义被污染的
			// key,且不同存储后端(local/S3)的行为不一致。
			storagePath := fmt.Sprintf("%d/%s", time.Now().UnixNano(), pathpkg.Base(file.Name))
			hasher := sha256.New()
			counter := &countingReader{r: rc}
			if err := dstStorage.Put(ctx, storagePath, io.TeeReader(counter, hasher), declaredSize, ""); err != nil {
				_ = rc.Close()
				return fmt.Errorf("put to storage: %w", err)
			}
			_ = rc.Close()
			entrySize := counter.n

			shaStr := hex.EncodeToString(hasher.Sum(nil))
			fileName := pathpkg.Base(file.Name)
			parentID := parent.ID
			fileNode := &models.Node{
				ID:          fileID,
				Name:        fileName,
				Path:        entryPath,
				IsDir:       false,
				ParentID:    &parentID,
				OwnerID:     user.UserID,
				StorageID:   dstNode.StorageID,
				StoragePath: &storagePath,
				SizeBytes:   entrySize,
				SHA256:      &shaStr,
			}
			if err := s.nodeRepo.Create(ctx, fileNode); err != nil {
				return fmt.Errorf("create file node: %w", err)
			}

			// 该条目解压成功,从待返还余额中核销(按实际写入字节数)。
			uncompressedRemaining -= entrySize
			extracted++
		}
	}

	// 有条目被安全策略拒绝:先落日志,再判断是否一个都没解出来。
	if len(rejected) > 0 {
		logger.Warn("operation: unzip rejected unsafe entries",
			zap.String("zip", zipPath),
			zap.Int("rejected", len(rejected)),
			zap.Int("extracted", extracted),
			zap.Strings("entries", rejected),
		)
		if extracted == 0 {
			return response.NewApiError(response.ErrCodeParamInvalid,
				fmt.Sprintf("压缩包内 %d 个条目全部因路径不合法被拒绝,未解压任何内容", len(rejected)))
		}
	}

	return nil
}

// validZipEntryName 校验 zip 条目名的每个非空路径段是否合法
// (统一走 pathpkg.ValidateName:NUL / 控制字符 / "." / ".." / 空段名判非法)。
// 反斜杠已由调用方统一替换为 "/",这里只需按 "/" 分段。
// 返回 false 表示整个条目应被拒绝(计入 rejected,不落盘、不建节点)。
func validZipEntryName(name string) bool {
	segments := strings.Split(name, "/")
	nonEmpty := 0
	for _, seg := range segments {
		if seg == "" {
			continue // zip 目录条目的末尾 "/"、路径中的 "//"
		}
		nonEmpty++
		if pathpkg.ValidateName(seg) == "" {
			return false
		}
	}
	return nonEmpty > 0
}

// countingReader 包装 io.Reader 并累计实际读出的字节数。
//
// 用于解压:zip 中央目录里的 UncompressedSize64 由打包方填写且不可信,
// 节点 SizeBytes 与配额核销必须以真正流向存储驱动的字节数为准。
type countingReader struct {
	r io.Reader
	n int64
}

// Read 实现 io.Reader,按底层实际读取的字节数累加计数。
func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

// ============================================================================
// 版本历史:列表与回滚
// ----------------------------------------------------------------------------
// 背景(R4 P1-3):此前后端仅在"保存覆盖"时写版本(sc_node_versions),但无任何读取/
// 回滚端点,用户无法查看历史或恢复旧版本。下面补齐两个服务端能力,供前端历史面板调用。
// ============================================================================

// ListVersions 列出某文件节点的历史版本(按创建时间倒序,最多 200 条)。
// 调用者需具备该节点的下载/查看权限,否则按权限错误拒绝(防止越权枚举他人版本)。
func (s *OperationService) ListVersions(ctx context.Context, user *UserContext, nodeID int64) ([]*models.NodeVersion, error) {
	node, err := s.nodeRepo.FindByID(ctx, nodeID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.NewApiError(response.ErrCodeNotFound, "节点不存在")
		}
		return nil, fmt.Errorf("operation: list versions find node: %w", err)
	}
	if err := s.permSvc.Check(ctx, user, node.Path, PermDownload); err != nil {
		return nil, err
	}
	versions, _, err := s.versionRepo.FindByNodeID(ctx, nodeID, repository.ListOptions{
		Page:     1,
		PageSize: 200,
		Sort:     "created_at",
		Order:    "desc",
	})
	if err != nil {
		return nil, fmt.Errorf("operation: list versions query: %w", err)
	}
	return versions, nil
}

// RestoreVersion 将某文件节点回滚到指定历史版本的内容。
// 调用者需具备该节点的上传/写入权限。回滚直接将节点内容(storage_path/size/sha)
// 指向该版本所对应的 blob(内容寻址,无需重新上传);更新 updated_at 触发前端列表刷新。
// 不影响已存在的其它版本,回滚本身不写新版本(如需可撤销,可再次回滚到更新的版本)。
func (s *OperationService) RestoreVersion(ctx context.Context, user *UserContext, versionID int64) (*models.Node, error) {
	ver, err := s.versionRepo.FindByID(ctx, versionID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.NewApiError(response.ErrCodeNotFound, "版本不存在")
		}
		return nil, fmt.Errorf("operation: restore version find: %w", err)
	}
	node, err := s.nodeRepo.FindByID(ctx, ver.NodeID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.NewApiError(response.ErrCodeNotFound, "节点不存在")
		}
		return nil, fmt.Errorf("operation: restore version find node: %w", err)
	}
	if err := s.permSvc.Check(ctx, user, node.Path, PermUpload); err != nil {
		return nil, err
	}
	if ver.StoragePath == "" {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "该版本无可恢复的内容")
	}
	sp := ver.StoragePath
	node.StoragePath = &sp
	if ver.SizeBytes != nil {
		node.SizeBytes = *ver.SizeBytes
	}
	if ver.SHA256 != "" {
		sha := ver.SHA256
		node.SHA256 = &sha
	}
	node.UpdatedAt = time.Now()
	if err := s.nodeRepo.Update(ctx, node); err != nil {
		return nil, fmt.Errorf("operation: restore version update node: %w", err)
	}
	return node, nil
}
