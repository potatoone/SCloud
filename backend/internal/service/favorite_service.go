// Package service 的收藏模块业务逻辑。
//
// favorite_service.go 实现:
//   - Add: 收藏文件/目录(校验 Read 权限)
//   - List: 列出当前用户的收藏(关联查询节点元信息)
//   - Remove: 取消收藏
//
// 跨模块调用只走 permission_service 接口。
package service

import (
	"context"
	"errors"
	"fmt"

	"gorm.io/gorm"

	"scloud/internal/http/response"
	"scloud/internal/models"
	pkgpath "scloud/internal/pkg/path"
	"scloud/internal/repository"
)

// ============================================================================
// 响应结构
// ============================================================================

// FavoriteItem 收藏列表项(含节点元信息)。
type FavoriteItem struct {
	Favorite   *models.Favorite
	Node       *models.Node // 关联的节点(可能已被删除,nil 表示节点已不存在)
	NodeExists bool         // 节点是否存在
}

// FavoriteListResult 收藏列表结果。
type FavoriteListResult struct {
	Items []FavoriteItem
	Total int64
}

// ============================================================================
// FavoriteService — 收藏服务
// ============================================================================

// nodeBatchRepo 收藏服务依赖的节点仓储接口:标准 CRUD + 批量 ID 查询
// (由 repository.NodeRepositoryExt 实现,消除收藏列表逐条 FindByID 的 N+1)。
type nodeBatchRepo interface {
	repository.NodeRepository
	FindByIDs(ctx context.Context, ids []int64) ([]*models.Node, error)
}

// FavoriteService 实现收藏模块的全部业务逻辑。
type FavoriteService struct {
	favRepo  repository.FavoriteRepository
	nodeRepo nodeBatchRepo
	permSvc  *PermissionService
}

// NewFavoriteService 创建收藏服务实例。
func NewFavoriteService(
	favRepo repository.FavoriteRepository,
	nodeRepo nodeBatchRepo,
	permSvc *PermissionService,
) *FavoriteService {
	return &FavoriteService{
		favRepo:  favRepo,
		nodeRepo: nodeRepo,
		permSvc:  permSvc,
	}
}

// ============================================================================
// Add — 收藏
// ============================================================================

// Add 收藏指定路径的文件/目录。
//
// 逻辑:
//  1. 权限校验 PermRead
//  2. 查找节点
//  3. 创建收藏记录(重复收藏返回 AlreadyExists)
func (s *FavoriteService) Add(ctx context.Context, user *UserContext, nodePath string) error {
	nodePath = pkgpath.Normalize(nodePath)

	// 权限校验:需要 Read 权限
	if err := s.permSvc.Check(ctx, user, nodePath, PermRead); err != nil {
		return err
	}

	// 查找节点
	node, err := s.nodeRepo.FindByPath(ctx, nodePath)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("favorite: Add find node: %w", err)
	}

	// 创建收藏记录
	fav := &models.Favorite{
		UserID: user.UserID,
		NodeID: node.ID,
	}
	if err := s.favRepo.Create(ctx, fav); err != nil {
		// 唯一约束冲突 = 已收藏
		if isDuplicateKeyErr(err) {
			return response.ErrAlreadyExists
		}
		return fmt.Errorf("favorite: Add create: %w", err)
	}

	return nil
}

// ============================================================================
// List — 列出收藏
// ============================================================================

// List 列出当前用户的收藏(分页),关联查询节点元信息。
// 节点已被删除的收藏项 NodeExists=false,前端可据此提示用户。
func (s *FavoriteService) List(ctx context.Context, user *UserContext, opts repository.ListOptions) (*FavoriteListResult, error) {
	favorites, total, err := s.favRepo.FindByUserID(ctx, user.UserID, opts)
	if err != nil {
		return nil, fmt.Errorf("favorite: List: %w", err)
	}

	// 批量查询所有收藏关联的节点(单次 WHERE id IN,消除逐条 FindByID 的 N+1)
	nodeIDs := make([]int64, 0, len(favorites))
	for _, fav := range favorites {
		nodeIDs = append(nodeIDs, fav.NodeID)
	}
	nodeMap := make(map[int64]*models.Node, len(nodeIDs))
	if len(nodeIDs) > 0 {
		nodes, err := s.nodeRepo.FindByIDs(ctx, nodeIDs)
		if err == nil {
			for _, n := range nodes {
				nodeMap[n.ID] = n
			}
		}
		// 查询失败时降级为逐条查询语义:全部视为节点不存在(与原实现容错行为一致)
	}

	// 权限复查:收藏之后 ACL 可能被撤销,列表不应继续回显已无权节点的
	// 路径与名称。按当前有效权限批量过滤(与逐项 Check 口径一致)。
	readable := make(map[int64]bool, len(nodeMap))
	if len(nodeMap) > 0 {
		nodes := make([]*models.Node, 0, len(nodeMap))
		for _, n := range nodeMap {
			if n != nil {
				nodes = append(nodes, n)
			}
		}
		if perms, perr := s.permSvc.EffectivePermForNodes(ctx, user, nodes); perr == nil {
			for id, p := range perms {
				readable[id] = p&PermRead == PermRead
			}
		}
		// 权限计算失败时不回显任何已存在节点(保守:宁可少显示,不可泄露元信息)
	}

	items := make([]FavoriteItem, 0, len(favorites))
	for _, fav := range favorites {
		item := FavoriteItem{
			Favorite: fav,
		}
		// 关联节点(不存在时 NodeExists=false)
		if node, ok := nodeMap[fav.NodeID]; ok && node != nil {
			// 节点存在但当前已无读权限(ACL 被撤销)→ 整项剔除。
			if !readable[fav.NodeID] {
				continue
			}
			item.Node = node
			item.NodeExists = true
		}
		items = append(items, item)
	}

	return &FavoriteListResult{Items: items, Total: total}, nil
}

// ============================================================================
// Remove — 取消收藏
// ============================================================================

// Remove 取消收藏。通过 node_id 定位收藏记录。
func (s *FavoriteService) Remove(ctx context.Context, user *UserContext, nodeID int64) error {
	if err := s.favRepo.Delete(ctx, user.UserID, nodeID); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("favorite: Remove: %w", err)
	}
	return nil
}

// RemoveByPath 取消收藏。通过路径查找节点后定位收藏记录。
func (s *FavoriteService) RemoveByPath(ctx context.Context, user *UserContext, nodePath string) error {
	nodePath = pkgpath.Normalize(nodePath)

	node, err := s.nodeRepo.FindByPath(ctx, nodePath)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("favorite: RemoveByPath find node: %w", err)
	}

	return s.Remove(ctx, user, node.ID)
}
