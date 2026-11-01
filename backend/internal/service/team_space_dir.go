// Package service 的团队空间目录落地能力。
//
// team_space_dir.go 把"空间 → 目录节点 → 成员 ACL"这三步收在一个窄接口后面,
// 由 main.go 装配(nodeRepo + aclRepo + 默认存储后端)。AdminService 只依赖接口,
// 与 NodeStorageStatChecker / UserPermInvalidator 的窄接口风格一致,也便于单测注入假实现。
//
// 为什么空间需要真实目录:ACL 是挂在**节点**上的(sc_acl_users.node_id),
// 不存在"给抽象空间授权"这回事。没有目录映射时,成员名单只是一份通讯录 ——
// 这正是本次要补的洞。
package service

import (
	"context"
	"errors"
	"fmt"

	"gorm.io/gorm"

	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/id"
	pkgpath "scloud/internal/pkg/path"
	"scloud/internal/repository"
)

// sharedRootPath 团队空间根目录的父路径。
// 复用共享空间挂载点(/shared):空间内容属于"共享"语义,且该挂载点有独立的存储后端
// 与配额口径(见 config.MountPathForID)。
const sharedRootPath = "/shared"

// TeamSpaceContentRemover 删除团队空间根目录子树(软删进回收站)。
// 窄接口:OperationService 实现,AdminService 只依赖它,避免反向依赖具体文件操作服务。
type TeamSpaceContentRemover interface {
	RemoveSubtreeToTrash(ctx context.Context, user *UserContext, path string) error
}

// TeamSpaceDirectory 团队空间根目录与成员 ACL 的落地能力(窄接口)。
type TeamSpaceDirectory interface {
	// CreateDir 创建目录(父级缺失时先补齐)。**路径已被占用时返回 ErrAlreadyExists**,
	// 不静默复用 —— 复用会让"改名后新建同名空间"与旧空间指向同一目录、共享同一批内容。
	CreateDir(ctx context.Context, path string, ownerID int64) (*models.Node, error)
	// EnsureDir 幂等确保目录存在(父级缺失时先补齐),已存在则直接返回。
	// 用于旧数据自愈(000017 之前创建的空间没有 root_path)。
	EnsureDir(ctx context.Context, path string, ownerID int64) (*models.Node, error)
	// SetUserPerm 在节点上为某用户设置权限位掩码(底层仓储为 upsert,可重复调用)。
	SetUserPerm(ctx context.Context, nodeID, userID int64, perm int16) error
	// RemoveUserPerm 删除某用户在该节点上的权限行(不存在也不报错)。
	RemoveUserPerm(ctx context.Context, nodeID, userID int64) error
	// SubtreeUsage 计算目录子树的占用字节数。根目录不存在时返回 0。
	SubtreeUsage(ctx context.Context, rootPath string) (int64, error)
}

// teamSpaceDirectory TeamSpaceDirectory 的默认实现。
type teamSpaceDirectory struct {
	nodeRepo         repository.NodeRepositoryExt // Ext 含 ListSubtreeByPath(单查询拉子树)
	aclRepo          repository.ACLRepository
	defaultStorageID string
}

// NewTeamSpaceDirectory 创建团队空间目录落地器。
//
// 参数:
//   - nodeRepo: 节点仓储(创建/查询空间根目录;需 NodeRepositoryExt 以支持子树统计)
//   - aclRepo: ACL 仓储(写/删成员的用户级权限行)
//   - defaultStorageID: 新目录归属的存储后端(与个人空间创建同口径)
func NewTeamSpaceDirectory(
	nodeRepo repository.NodeRepositoryExt,
	aclRepo repository.ACLRepository,
	defaultStorageID string,
) TeamSpaceDirectory {
	return &teamSpaceDirectory{nodeRepo: nodeRepo, aclRepo: aclRepo, defaultStorageID: defaultStorageID}
}

// ============================================================================
// 目录
// ============================================================================

// CreateDir 创建目录;路径被占用时返回 ErrAlreadyExists。
func (d *teamSpaceDirectory) CreateDir(ctx context.Context, path string, ownerID int64) (*models.Node, error) {
	existing, err := d.find(ctx, path)
	if err != nil {
		return nil, err
	}
	if existing != nil {
		return nil, response.ErrAlreadyExists
	}
	parent, err := d.ensureParent(ctx, path, ownerID)
	if err != nil {
		return nil, err
	}
	return d.create(ctx, path, parent, ownerID)
}

// EnsureDir 幂等确保目录存在。
func (d *teamSpaceDirectory) EnsureDir(ctx context.Context, path string, ownerID int64) (*models.Node, error) {
	existing, err := d.find(ctx, path)
	if err != nil {
		return nil, err
	}
	if existing != nil {
		return existing, nil
	}
	parent, err := d.ensureParent(ctx, path, ownerID)
	if err != nil {
		return nil, err
	}
	return d.create(ctx, path, parent, ownerID)
}

// find 按路径查询目录节点:不存在返回 (nil, nil);命中文件节点视为异常(同名冲突)。
func (d *teamSpaceDirectory) find(ctx context.Context, path string) (*models.Node, error) {
	node, err := d.nodeRepo.FindByPath(ctx, path)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil
		}
		return nil, fmt.Errorf("team space dir: find %s: %w", path, err)
	}
	if node != nil && !node.IsDir {
		return nil, response.NewApiError(response.ErrCodeParamInvalid,
			fmt.Sprintf("路径 %s 已被同名文件占用", path))
	}
	return node, nil
}

// ensureParent 确保父目录存在并返回其节点。父级为根("/")时返回 nil(顶层节点无父)。
func (d *teamSpaceDirectory) ensureParent(ctx context.Context, path string, ownerID int64) (*models.Node, error) {
	dir := pkgpath.Dir(path)
	if dir == "" || dir == "/" || dir == "." {
		return nil, nil
	}
	return d.EnsureDir(ctx, dir, ownerID)
}

// create 落库新目录节点。并发撞唯一索引(path)时改用已存在的节点 ——
// 与 user_service.createPersonalSpace 的竞态兜底同一思路。
func (d *teamSpaceDirectory) create(ctx context.Context, path string, parent *models.Node, ownerID int64) (*models.Node, error) {
	newID, err := id.Next()
	if err != nil {
		return nil, fmt.Errorf("team space dir: generate id: %w", err)
	}
	node := &models.Node{
		ID:        newID,
		Name:      pkgpath.Base(path),
		Path:      path,
		IsDir:     true,
		OwnerID:   ownerID,
		StorageID: d.defaultStorageID,
	}
	if parent != nil {
		parentID := parent.ID
		node.ParentID = &parentID
	}
	if err := d.nodeRepo.Create(ctx, node); err != nil {
		if isDuplicateKeyErr(err) {
			existing, ferr := d.nodeRepo.FindByPath(ctx, path)
			if ferr != nil {
				return nil, fmt.Errorf("team space dir: re-find %s: %w", path, ferr)
			}
			return existing, nil
		}
		return nil, fmt.Errorf("team space dir: create %s: %w", path, err)
	}
	return node, nil
}

// ============================================================================
// 成员 ACL
// ============================================================================

// SetUserPerm 在节点上为某用户设置权限位掩码(底层 upsert)。
func (d *teamSpaceDirectory) SetUserPerm(ctx context.Context, nodeID, userID int64, perm int16) error {
	aclID, err := id.Next()
	if err != nil {
		return fmt.Errorf("team space dir: generate acl id: %w", err)
	}
	if err := d.aclRepo.SetUserACL(ctx, &models.ACLUser{
		ID:     aclID,
		NodeID: nodeID,
		UserID: userID,
		Perm:   perm,
	}); err != nil {
		return fmt.Errorf("team space dir: set user acl: %w", err)
	}
	return nil
}

// RemoveUserPerm 删除某用户在该节点上的权限行。
func (d *teamSpaceDirectory) RemoveUserPerm(ctx context.Context, nodeID, userID int64) error {
	if err := d.aclRepo.DeleteUserACL(ctx, nodeID, userID); err != nil {
		return fmt.Errorf("team space dir: delete user acl: %w", err)
	}
	return nil
}

// SubtreeUsage 计算目录子树的占用字节数(根目录本身不计)。
//
// 用 ListSubtreeByPath 单查询拉取全部子孙节点后求和 —— 目录节点的 size_bytes 为 0
// (仓库另有 SumSizeByParent 按层求和,目录不维护聚合大小),因此只累加文件大小即可,
// 不会重复计数。空间数量有限、树通常不大,载入内存求和是可接受的代价。
func (d *teamSpaceDirectory) SubtreeUsage(ctx context.Context, rootPath string) (int64, error) {
	if _, err := d.nodeRepo.FindByPath(ctx, rootPath); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return 0, nil
		}
		return 0, fmt.Errorf("team space dir: find %s: %w", rootPath, err)
	}

	descendants, err := d.nodeRepo.ListSubtreeByPath(ctx, rootPath)
	if err != nil {
		return 0, fmt.Errorf("team space dir: list subtree %s: %w", rootPath, err)
	}

	var total int64
	for _, n := range descendants {
		total += n.SizeBytes
	}
	return total, nil
}
