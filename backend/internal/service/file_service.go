// Package service 的文件浏览/元数据服务。
//
// file_service.go 实现:
//   - List: 列目录(分页/排序/目录优先/权限掩码)
//   - Tree: 目录树(惰性加载,只返回直接子目录)
//   - Meta: 单文件/目录元信息
//   - Properties: 属性详情(目录含子项统计)
//   - Mkdir: 新建目录
//
// 所有方法必经 PermissionService 权限校验。
package service

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"gorm.io/gorm"

	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/id"
	pathpkg "scloud/internal/pkg/path"
	"scloud/internal/repository"
)

// ============================================================================
// FileService — 文件浏览/元数据服务
// ============================================================================

// FileService 提供文件浏览与元数据查询能力。
type FileService struct {
	nodeRepo repository.NodeRepository
	permSvc  *PermissionService
}

// NewFileService 创建文件浏览服务实例。
func NewFileService(nodeRepo repository.NodeRepository, permSvc *PermissionService) *FileService {
	return &FileService{
		nodeRepo: nodeRepo,
		permSvc:  permSvc,
	}
}

// ============================================================================
// List — 列目录
// ============================================================================

// ListResult 列目录结果。
type ListResult struct {
	Items []NodeWithPerms `json:"items"`
	Total int64           `json:"total"`
}

// NodeWithPerms 节点 + 当前用户权限掩码。
type NodeWithPerms struct {
	Node  *models.Node
	Perms int
}

// List 列出指定目录的子节点(分页/排序/目录优先)。
// 对每个子节点附加当前用户的有效权限掩码。
//
// 逻辑:
//  1. 权限校验 PermRead
//  2. nodeRepo.FindByParent 获取子节点
//  3. 对每个子节点计算 EffectivePerm(列表场景只计算写/删/分享位)
//  4. 返回 { items, total }
func (s *FileService) List(ctx context.Context, user *UserContext, dirPath string, opts repository.ListOptions) (*ListResult, error) {
	// 规范化路径
	dirPath = pathpkg.Normalize(dirPath)

	// 权限校验:需要 Read 权限。
	//
	// 空间根(/、/home、/shared)是"容器"而不是普通目录:普通成员在这些根上
	// 通常没有任何 ACL,Check 会直接 403,于是侧边栏的"共享空间"入口对全体
	// 普通成员都是死的(实测 bob 请求 /files?path=/shared → 403)。
	// 容器的正确语义是"列出你有权看到的东西",因此对容器根降级为逐子节点过滤,
	// 而不是整体拒绝;看不到任何子节点时返回空列表(依然 200)。
	if err := s.permSvc.Check(ctx, user, dirPath, PermRead); err != nil {
		if !isBrowsableContainer(dirPath) {
			return nil, err
		}
		return s.listContainerChildren(ctx, user, dirPath, opts)
	}

	// 查找目录节点
	node, err := s.nodeRepo.FindByPath(ctx, dirPath)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrNotFound
		}
		return nil, fmt.Errorf("file_service: List find dir: %w", err)
	}

	// 必须是目录
	if !node.IsDir {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "路径不是目录")
	}

	// 获取子节点
	nodes, total, err := s.nodeRepo.FindByParent(ctx, &node.ID, opts)
	if err != nil {
		return nil, fmt.Errorf("file_service: List find children: %w", err)
	}

	// 对每个子节点附加权限掩码
	// 优化:如果用户是 admin 或目录 owner,所有子节点全权限
	isFullPerms := user.Role == "admin" || node.OwnerID == user.UserID

	items := make([]NodeWithPerms, 0, len(nodes))
	if isFullPerms {
		allPerms := PermRead | PermWrite | PermDelete | PermShare | PermUpload | PermDownload
		for _, n := range nodes {
			items = append(items, NodeWithPerms{Node: n, Perms: allPerms})
		}
		return &ListResult{Items: items, Total: total}, nil
	}

	// 批量计算子节点的有效权限:
	// 单条递归 CTE 解析每个子节点的最近 ACL 祖先,相同 ACL 节点的
	// 兄弟节点复用同一次用户/组 ACL 查询,消除逐节点 EffectivePerm 的 N+1。
	permMap, err := s.permSvc.EffectivePermForNodes(ctx, user, nodes)
	if err != nil {
		// 权限批量计算失败,回退为逐节点计算(失败默认只读)
		for _, n := range nodes {
			perms := PermRead
			if p, err := s.permSvc.EffectivePerm(ctx, user, n.Path); err == nil {
				perms = p
			}
			items = append(items, NodeWithPerms{Node: n, Perms: perms})
		}
		return &ListResult{Items: items, Total: total}, nil
	}
	for _, n := range nodes {
		perms := PermRead
		if p, ok := permMap[n.ID]; ok {
			perms = p
		}
		items = append(items, NodeWithPerms{Node: n, Perms: perms})
	}

	return &ListResult{Items: items, Total: total}, nil
}

// browsableContainers 可浏览的顶层容器(路径须已规范化)。
//
// 这些节点是"空间入口"而非普通目录:其可见性由子节点的权限决定,
// 而不是容器本身有没有 ACL。/trash 由回收站接口单独承载,不在此列。
var browsableContainers = map[string]bool{
	"/":       true,
	"/home":   true,
	"/shared": true,
}

// isBrowsableContainer 判断路径是否为可浏览的顶层容器。
func isBrowsableContainer(p string) bool {
	return browsableContainers[p]
}

// listContainerChildren 列出容器根节点下"当前用户有权看到"的子节点。
//
// 只在容器本身没有 Read 权限时使用:此时不整体拒绝,而是逐个子节点计算有效
// 权限后过滤,让"共享空间"这类入口对普通成员可用(看到自己所属的团队空间、
// 被授予的目录),同时不泄露任何无权节点 —— 无 ACL 的子节点拿不到 PermRead。
func (s *FileService) listContainerChildren(ctx context.Context, user *UserContext, dirPath string, opts repository.ListOptions) (*ListResult, error) {
	root, err := s.nodeRepo.FindByPath(ctx, dirPath)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrNotFound
		}
		return nil, fmt.Errorf("file_service: list container find dir: %w", err)
	}
	if !root.IsDir {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "路径不是目录")
	}

	nodes, _, err := s.nodeRepo.FindByParent(ctx, &root.ID, opts)
	if err != nil {
		return nil, fmt.Errorf("file_service: list container find children: %w", err)
	}

	permMap, err := s.permSvc.EffectivePermForNodes(ctx, user, nodes)
	if err != nil {
		// 批量计算失败时逐节点回退;仍然只保留可读项,不因报错而放行全部。
		permMap = nil
	}

	items := make([]NodeWithPerms, 0, len(nodes))
	visible := 0
	for _, n := range nodes {
		perms, ok := permMap[n.ID]
		if !ok {
			if p, perr := s.permSvc.EffectivePerm(ctx, user, n.Path); perr == nil {
				perms = p
			}
		}
		if perms&PermRead == 0 {
			continue
		}
		items = append(items, NodeWithPerms{Node: n, Perms: perms})
		visible++
	}
	return &ListResult{Items: items, Total: int64(visible)}, nil
}

// ============================================================================
// Tree — 目录树(惰性加载)
// ============================================================================

// Tree 返回指定目录的直接子目录列表(不返回文件)。
// 前端展开节点时再请求子树,降低传输量。
func (s *FileService) Tree(ctx context.Context, user *UserContext, dirPath string) ([]*models.Node, error) {
	dirPath = pathpkg.Normalize(dirPath)

	// 权限校验
	if err := s.permSvc.Check(ctx, user, dirPath, PermRead); err != nil {
		return nil, err
	}

	// 查找目录节点
	node, err := s.nodeRepo.FindByPath(ctx, dirPath)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrNotFound
		}
		return nil, fmt.Errorf("file_service: Tree find dir: %w", err)
	}

	// 获取直接子目录
	dirs, err := s.nodeRepo.FindChildrenDirs(ctx, &node.ID)
	if err != nil {
		return nil, fmt.Errorf("file_service: Tree find children: %w", err)
	}

	return dirs, nil
}

// HasChildDirsBatch 批量检查哪些目录节点含有子目录。
// 供目录树 handler 使用,决定是否显示展开箭头。
func (s *FileService) HasChildDirsBatch(ctx context.Context, ids []int64) (map[int64]bool, error) {
	return s.nodeRepo.HasChildDirsBatch(ctx, ids)
}

// ============================================================================
// Meta — 单文件/目录元信息
// ============================================================================

// MetaResult 元信息结果。
type MetaResult struct {
	Node  *models.Node
	Perms int
}

// Meta 返回单文件/目录的元信息(名称/大小/类型/时间/sha256/存储/权限)。
func (s *FileService) Meta(ctx context.Context, user *UserContext, path string) (*MetaResult, error) {
	path = pathpkg.Normalize(path)

	// 权限校验
	if err := s.permSvc.Check(ctx, user, path, PermRead); err != nil {
		return nil, err
	}

	// 查找节点
	node, err := s.nodeRepo.FindByPath(ctx, path)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrNotFound
		}
		return nil, fmt.Errorf("file_service: Meta find node: %w", err)
	}

	// 计算权限
	perms, err := s.permSvc.EffectivePerm(ctx, user, path)
	if err != nil {
		return nil, err
	}

	return &MetaResult{Node: node, Perms: perms}, nil
}

// ============================================================================
// Properties — 属性详情(目录含子项统计)
// ============================================================================

// PropertiesResult 属性详情结果。
type PropertiesResult struct {
	Node       *models.Node
	Perms      int
	ChildCount int64 // 子项数量(目录)
	TotalSize  int64 // 子项合计大小(目录)
}

// Properties 返回文件/目录的详细属性,目录额外返回子项数量与合计大小。
func (s *FileService) Properties(ctx context.Context, user *UserContext, path string) (*PropertiesResult, error) {
	path = pathpkg.Normalize(path)

	// 权限校验
	if err := s.permSvc.Check(ctx, user, path, PermRead); err != nil {
		return nil, err
	}

	// 查找节点
	node, err := s.nodeRepo.FindByPath(ctx, path)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrNotFound
		}
		return nil, fmt.Errorf("file_service: Properties find node: %w", err)
	}

	// 计算权限
	perms, err := s.permSvc.EffectivePerm(ctx, user, path)
	if err != nil {
		return nil, err
	}

	result := &PropertiesResult{
		Node:  node,
		Perms: perms,
	}

	// 目录:额外返回子项统计
	if node.IsDir {
		childCount, err := s.nodeRepo.CountByParent(ctx, &node.ID)
		if err != nil {
			return nil, fmt.Errorf("file_service: Properties count children: %w", err)
		}
		result.ChildCount = childCount

		totalSize, err := s.nodeRepo.SumSizeByParent(ctx, &node.ID)
		if err != nil {
			return nil, fmt.Errorf("file_service: Properties sum size: %w", err)
		}
		result.TotalSize = totalSize
	}

	return result, nil
}

// ============================================================================
// Mkdir — 新建目录
// ============================================================================

// Mkdir 在指定父目录下创建新目录。
//
// 逻辑:
//  1. 权限校验 PermUpload
//  2. 路径规范化 + 防穿越
//  3. 同名冲突 → 返回错误码
//  4. node_repo.Create 目录节点
//  5. 失效权限缓存子树(新目录继承父权限,无需额外 ACL)
func (s *FileService) Mkdir(ctx context.Context, user *UserContext, parentPath string, name string) (*models.Node, error) {
	// 规范化父目录路径
	parentPath = pathpkg.Normalize(parentPath)

	// 目录名校验:统一走 pkgpath.ValidateName。
	//
	// 此前此处只拒 "/"、"\"、"."、".." 与空串,漏掉了 NUL 与控制字符:
	//   - 名称含 "\u0000" 会直达 PostgreSQL(text 类型无法表示 \x00)→ 数据库
	//     错误经 RespondError 变成 HTTP 500 暴露给调用方;
	//   - 名称含 "\r"/"\n"/"\t" 则被原样入库,这类名字在 Windows/NTFS 上根本
	//     无法创建,后续下载、WebDAV 同步、解压全部错乱。
	// 与上传链路(upload_service.sanitizeName)共用同一份实现,避免再次分叉。
	name = pathpkg.ValidateName(name)
	if name == "" {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "目录名非法")
	}

	// 权限校验:需要 Upload 权限
	if err := s.permSvc.Check(ctx, user, parentPath, PermUpload); err != nil {
		return nil, err
	}

	// 查找父目录
	parentNode, err := s.nodeRepo.FindByPath(ctx, parentPath)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrNotFound
		}
		return nil, fmt.Errorf("file_service: Mkdir find parent: %w", err)
	}
	if !parentNode.IsDir {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "父路径不是目录")
	}

	// 构造新路径
	newPath := pathpkg.Join(parentPath, name)

	// 同名冲突检查
	existing, err := s.nodeRepo.FindByPath(ctx, newPath)
	if err == nil && existing != nil {
		return nil, response.ErrAlreadyExists
	}
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, fmt.Errorf("file_service: Mkdir check conflict: %w", err)
	}

	// 生成节点 ID
	nodeID, err := id.Next()
	if err != nil {
		return nil, fmt.Errorf("file_service: Mkdir generate id: %w", err)
	}

	// 构造目录节点
	dirNode := &models.Node{
		ID:        nodeID,
		ParentID:  &parentNode.ID,
		Name:      name,
		Path:      newPath,
		IsDir:     true,
		StorageID: parentNode.StorageID,
		OwnerID:   user.UserID,
	}

	// 使用乐观锁创建(clause.OnConflict 处理并发创建同名目录的情况)
	if err := s.nodeRepo.Create(ctx, dirNode); err != nil {
		// 检查是否为唯一约束冲突
		if isDuplicateKeyErr(err) {
			return nil, response.ErrAlreadyExists
		}
		return nil, fmt.Errorf("file_service: Mkdir create: %w", err)
	}

	// 失效权限缓存子树
	s.permSvc.InvalidateCacheByPath(ctx, newPath)

	return dirNode, nil
}

// ============================================================================
// Recent — 最近访问文件
// ============================================================================

// Recent 返回当前用户最近更新的文件列表（非目录，按 updated_at DESC 排序）。
//
// total 与 items 语义统一:两者都只统计/返回文件(不含目录)。
// 由于 NodeRepository.FindByOwnerID 的 total 含目录且不支持按 is_dir 过滤,
// 这里在服务层按 "updated_at DESC" 逐页扫描 owner 节点,过滤目录后自行计数,
// 并按目标分页窗口截取 items(避免 total 含目录而 items 过滤目录导致的分页错乱)。
func (s *FileService) Recent(ctx context.Context, user *UserContext, opts repository.ListOptions) (*ListResult, error) {
	page := opts.Page
	if page < 1 {
		page = 1
	}
	pageSize := opts.PageSize
	if pageSize <= 0 {
		pageSize = 50
	}
	skip := (page - 1) * pageSize

	// owner 自身文件，全权限
	allPerms := PermRead | PermWrite | PermDelete | PermShare | PermUpload | PermDownload
	items := make([]NodeWithPerms, 0, pageSize)
	var totalFiles int64

	// 扫描批大小取较大值以减少往返;每次调用受 handler 的 pageSize 上限(500)约束。
	const scanBatch = 500
	for scanPage := 1; ; scanPage++ {
		nodes, _, err := s.nodeRepo.FindByOwnerID(ctx, user.UserID, repository.ListOptions{
			Page:     scanPage,
			PageSize: scanBatch,
			Sort:     "updated_at",
			Order:    "desc",
		})
		if err != nil {
			return nil, fmt.Errorf("file_service: Recent query: %w", err)
		}

		for _, n := range nodes {
			if n.IsDir {
				continue // 目录不参与"最近文件"列表
			}
			if totalFiles >= int64(skip) && len(items) < pageSize {
				items = append(items, NodeWithPerms{Node: n, Perms: allPerms})
			}
			totalFiles++
		}

		if len(nodes) < scanBatch {
			break
		}
	}

	return &ListResult{Items: items, Total: totalFiles}, nil
}

// ============================================================================
// 辅助函数
// ============================================================================

// isDuplicateKeyErr 判断是否为唯一约束冲突错误。
func isDuplicateKeyErr(err error) bool {
	if err == nil {
		return false
	}
	// GORM/pg/sqlite 唯一约束冲突错误特征
	msg := err.Error()
	return strings.Contains(msg, "duplicate key") ||
		strings.Contains(msg, "UNIQUE constraint") ||
		strings.Contains(msg, "Duplicate entry") ||
		errors.Is(err, gorm.ErrDuplicatedKey)
}
