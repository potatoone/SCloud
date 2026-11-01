package service

// PermissionService 提供基于位掩码的文件权限校验(REST + WebDAV 共用)。
//
// 权限模型:admin 与节点 owner 绕过校验(全权限);其余用户沿 parent_id 向上
// 找到最近的"有 ACL 的祖先",取该节点上用户级 ACL 与组级 ACL 的并集。
// 因此"授予 = 授予整棵子树",而更深层的 ACL 可以收窄外层授予。
// 数据库表结构与授权接口见 docs/features/permissions.md。

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"go.uber.org/zap"
	"gorm.io/gorm"

	"scloud/internal/cache"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/id"
	"scloud/internal/pkg/indexsignal"
	"scloud/internal/pkg/logger"
	pkgpath "scloud/internal/pkg/path"
	"scloud/internal/repository"
)

// ===== 常量段(CONTRACT 冻结)=====
// 权限位掩码常量,与前端 web/src/types/permission.ts 一一对应,禁止修改。
// 各常量可按位或组合,例如 PermRead|PermWrite 表示同时具备读/写权限。
const (
	PermRead     = 1 << 0 // 1  读取(列目录/查看文件内容)
	PermWrite    = 1 << 1 // 2  写入/修改(新建/重命名/编辑)
	PermDelete   = 1 << 2 // 4  删除
	PermShare    = 1 << 3 // 8  分享(创建分享链接)
	PermUpload   = 1 << 4 // 16 上传
	PermDownload = 1 << 5 // 32 下载
)

// ===== 实现段(BE-CORE 编写)=====

// ============================================================================
// 类型定义
// ============================================================================

// UserContext 表示当前操作用户的基本信息,由 handler 从中间件 context 构造后传入。
// PermissionService 在权限计算时自动获取用户的所属组,无需 handler 预先填充 GroupIDs。
type UserContext struct {
	UserID int64  // 用户 ID
	Role   string // 角色: admin / user
	// ReadOnly 应用密码只读模式(WebDAV 应用密码创建时设定),为 true 时拦截写方法。
	ReadOnly bool
	// PathPrefix 应用密码的受限路径前缀。WebDAV Basic 分支由 VerifyAppPassword
	// 直接填充,再由中间件写入 context(见 WithPathScope);REST 分支由中间件
	// 按 AppPasswordID 回查后写入 context。PermissionService 只信任 ctx 中的值。
	PathPrefix string
	// AppPasswordID 匹配到的应用密码 ID。登录时写入 access token claims,
	// 供后续每个请求回查当前限域信息(撤销/过期/前缀修改即时生效)。
	AppPasswordID int64
}

// ACLRepo 是 PermissionService 依赖的 ACL 仓储接口(含 HasAnyACL 扩展方法)。
// 使用 repository.ACLRepositoryExt,它扩展了 repository.ACLRepository 并增加了 HasAnyACL。
type ACLRepo = repository.ACLRepositoryExt

// NodeRepo 是 PermissionService 依赖的节点仓储接口。
// 在 repository.NodeRepository 基础上追加剧量/递归查询方法(由 NodeRepositoryExt 实现)。
type NodeRepo interface {
	repository.NodeRepository
	// FindByIDs 批量按 ID 查询节点("共享给我"列表用,消除逐条 FindByID 的 N+1)。
	FindByIDs(ctx context.Context, ids []int64) ([]*models.Node, error)
	// FindNearestACLAncestors 批量查找每个节点的最近有 ACL 的祖先(递归 CTE,单查询)。
	FindNearestACLAncestors(ctx context.Context, nodeIDs []int64, maxDepth int) (map[int64]int64, error)
}

// ============================================================================
// PermissionService — 权限计算服务
// ============================================================================

// PermissionService 提供基于位掩码的文件权限校验(REST + WebDAV 共用)。
// 所有文件操作必经此模块的 Check 方法。
type PermissionService struct {
	nodeRepo      NodeRepo
	aclRepo       ACLRepo
	groupRepo     repository.GroupRepository
	userRepo      repository.UserRepository
	teamSpaceRepo repository.TeamSpaceRepository // 可为 nil(无团队空间能力时),团队空间 ACL 边界校验用
	redis         *cache.Redis                   // 可为 nil(无缓存模式)
	cacheTTL      time.Duration
	// officeRevoker 协作会话撤销回调(装配期注入,可为 nil)。
	// ACL 降权/撤权时通知 office 关闭该用户已建连的协作会话(B3 即时收权)。
	officeRevoker func(context.Context, int64)
}

// SetOfficeRevoker 注入协作会话撤销回调(装配期调用;nil 表示不通知)。
func (s *PermissionService) SetOfficeRevoker(fn func(context.Context, int64)) {
	s.officeRevoker = fn
}

// recordOfficeRevoke 通知 office 关闭指定用户的协作会话;userID<=0 时忽略。
func (s *PermissionService) recordOfficeRevoke(ctx context.Context, userID int64) {
	if s.officeRevoker != nil && userID > 0 {
		s.officeRevoker(ctx, userID)
	}
}

// recordOfficeRevokeGroup 组级权限变更时展开成员并逐个撤销。
// 组通常很小;最多 5 页(2500 人)防止异常大组把一次 ACL 请求拖成无限循环。
func (s *PermissionService) recordOfficeRevokeGroup(ctx context.Context, groupID int64) {
	if s.officeRevoker == nil || groupID <= 0 || s.groupRepo == nil {
		return
	}
	const pageSize = 500
	for page := 1; page <= 5; page++ {
		members, total, err := s.groupRepo.FindMembers(ctx, groupID, page, pageSize, "")
		if err != nil {
			return
		}
		for _, m := range members {
			s.recordOfficeRevoke(ctx, m.ID)
		}
		if len(members) < pageSize || int64(page*pageSize) >= total {
			return
		}
	}
}

// NewPermissionService 创建权限服务实例。
//
// 参数:
//   - nodeRepo: 节点仓储(查询节点/父链)
//   - aclRepo: ACL 仓储(含 HasAnyACL 扩展方法)
//   - groupRepo: 用户组仓储(获取用户所属组)
//   - userRepo: 用户仓储(ACL 授权目标选择器:按关键字检索用户)
//   - redis: Redis 客户端(可为 nil,降级为无缓存模式)
func NewPermissionService(
	nodeRepo NodeRepo,
	aclRepo ACLRepo,
	groupRepo repository.GroupRepository,
	userRepo repository.UserRepository,
	teamSpaceRepo repository.TeamSpaceRepository,
	redis *cache.Redis,
) *PermissionService {
	return &PermissionService{
		nodeRepo:      nodeRepo,
		aclRepo:       aclRepo,
		groupRepo:     groupRepo,
		userRepo:      userRepo,
		teamSpaceRepo: teamSpaceRepo,
		redis:         redis,
		cacheTTL:      5 * time.Minute,
	}
}

// teamSpaceNameOf 从节点路径解析其所属团队空间的名称。
// 团队空间根恒为 /shared/<name> 形态;该路径或其任意子树节点都返回空间名。
// 非团队空间路径(如 /home/<user>、普通文件)返回 ("", false)。
func teamSpaceNameOf(path string) (string, bool) {
	rest, ok := strings.CutPrefix(path, "/shared/")
	if !ok || rest == "" {
		return "", false
	}
	name := strings.SplitN(rest, "/", 2)[0]
	if name == "" {
		return "", false
	}
	return name, true
}

// ============================================================================
// Check — 权限校验入口
// ============================================================================

// Check 校验用户对指定路径是否具备给定权限位。
// 返回 nil 表示有权限,返回 *response.ApiError 表示无权限。
//
// 逻辑:
//  1. admin 角色 → 绕过,直接通过
//  2. 节点 owner → 对自己文件全权限
//  3. 计算 EffectivePerm,按位与校验
func (s *PermissionService) Check(ctx context.Context, user *UserContext, path string, action int) error {
	path = pkgpath.Normalize(path)

	// 应用密码路径限域必须在 admin / owner 短路之前判定:
	// RequireRealUser 只挡 /admin/*,挡不住 admin 账号签发的应用密码会话
	// 在普通文件端点上绕过 path_prefix。
	if !pathAllowed(ctx, path) {
		return response.ErrNoPermission
	}

	// admin 绕过
	if user.Role == "admin" {
		return nil
	}

	// 查找节点
	node, err := s.nodeRepo.FindByPath(ctx, path)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("permission: find node %s: %w", path, err)
	}

	// owner 对自己文件全权限
	if node.OwnerID == user.UserID {
		return nil
	}

	// 计算有效权限
	perm, err := s.EffectivePerm(ctx, user, path)
	if err != nil {
		return err
	}

	if (perm & action) != action {
		return response.ErrNoPermission
	}
	return nil
}

// CheckNodes 批量校验一组节点的权限位(Check 的批量版本,消除逐节点 N+1)。
//
// 语义与 Check 保持一致:
//   - admin 直接通过;
//   - 节点属主对该节点全权限(EffectivePermForNodes 内做同样短路);
//   - 其余节点按"就近 ACL"计算有效权限并逐位比较,任一节点不满足即返回
//     ErrNoPermission —— 调用方(zip 打包前置校验)需要的是"整棵子树可打包"
//     这一个结论,不做"部分通过"的返回。
//
// 节点不存在/已删除时按"无权限"处理(权限计算找不到节点即为 0),失败方向是拒绝。
func (s *PermissionService) CheckNodes(ctx context.Context, user *UserContext, nodes []*models.Node, perm int) error {
	if len(nodes) == 0 {
		return nil
	}
	// 与 Check 同口径:任一节点越出应用密码限域即整批拒绝(短路之前判定)。
	for _, n := range nodes {
		if !pathAllowed(ctx, n.Path) {
			return response.ErrNoPermission
		}
	}
	if user.Role == "admin" {
		return nil
	}

	perms, err := s.EffectivePermForNodes(ctx, user, nodes)
	if err != nil {
		return err
	}
	for _, n := range nodes {
		if (perms[n.ID] & perm) != perm {
			return response.ErrNoPermission
		}
	}
	return nil
}

// ============================================================================
// EffectivePerm — 有效权限计算
// ============================================================================

// EffectivePerm 计算用户对指定路径的有效权限掩码。
//
// 逻辑:
//  1. admin → 全权限
//  2. owner → 全权限
//  3. 沿父链向上查找最近的有 ACL 的祖先节点
//  4. 收集该节点上的用户级 ACL + 组级 ACL,取并集
//  5. 返回最终掩码
func (s *PermissionService) EffectivePerm(ctx context.Context, user *UserContext, path string) (int, error) {
	path = pkgpath.Normalize(path)

	// 应用密码路径限域(短路之前判定):越界节点有效权限为 0。
	// 列表展示也走这里,保证「看得见」与「点得动」口径一致。
	if !pathAllowed(ctx, path) {
		return 0, nil
	}

	// admin 全权限
	if user.Role == "admin" {
		return PermRead | PermWrite | PermDelete | PermShare | PermUpload | PermDownload, nil
	}

	// 查找节点
	node, err := s.nodeRepo.FindByPath(ctx, path)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return 0, response.ErrNotFound
		}
		return 0, fmt.Errorf("permission: find node %s: %w", path, err)
	}

	// owner 全权限
	if node.OwnerID == user.UserID {
		return PermRead | PermWrite | PermDelete | PermShare | PermUpload | PermDownload, nil
	}

	// 尝试从缓存读取
	if s.redis != nil {
		if perm, ok := s.getCachedPerm(ctx, user.UserID, path); ok {
			return perm, nil
		}
	}

	// 沿父链向上查找最近的有 ACL 的节点
	nearestNodeID, found, err := s.findNearestACLNode(ctx, node)
	if err != nil {
		return 0, err
	}
	if !found {
		// 整条父链都没有 ACL,无权限
		// 缓存结果
		if s.redis != nil {
			s.setCachedPerm(ctx, user.UserID, path, 0)
		}
		return 0, nil
	}

	// ACL 挂载点的属主对本子树同样拥有全权限。
	// ACL 管理权本来就在目录属主手中(manageableNode: owner-or-admin),
	// 若属主对"他人写入自己目录的节点"零权限位(节点 OwnerID 记为写入者),
	// 就会形成管理盲点:无法单独读/改/删被植入的文件,只能整目录删除。
	// 与节点 owner 短路口径保持一致,这里对"最近 ACL 祖先的属主"短路。
	if aclNode, nerr := s.nodeRepo.FindByID(ctx, nearestNodeID); nerr == nil && aclNode != nil && aclNode.OwnerID == user.UserID {
		allPerms := PermRead | PermWrite | PermDelete | PermShare | PermUpload | PermDownload
		if s.redis != nil {
			s.setCachedPerm(ctx, user.UserID, path, allPerms)
		}
		return allPerms, nil
	}

	// 获取用户所属组
	groupIDs, err := s.getUserGroups(ctx, user.UserID)
	if err != nil {
		return 0, fmt.Errorf("permission: get user groups: %w", err)
	}

	// 收集用户级 ACL + 组级 ACL,取并集
	perm := 0

	userACL, err := s.aclRepo.FindUserACL(ctx, nearestNodeID, user.UserID)
	if err == nil && userACL != nil {
		perm |= int(userACL.Perm)
	}

	if len(groupIDs) > 0 {
		groupACLs, err := s.aclRepo.FindGroupACLs(ctx, nearestNodeID, groupIDs)
		if err != nil {
			return 0, fmt.Errorf("permission: find group ACLs: %w", err)
		}
		for _, ga := range groupACLs {
			perm |= int(ga.Perm)
		}
	}

	// 缓存结果
	if s.redis != nil {
		s.setCachedPerm(ctx, user.UserID, path, perm)
	}

	return perm, nil
}

// findNearestACLNode 从当前节点沿 parent_id 向上查找最近的有 ACL 记录的祖先节点。
// 返回 (nodeID, found, error)。found=false 表示整条父链都无 ACL。
// 性能:使用单条递归 CTE 完成父链遍历与 ACL 判定(双方言兼容),
// 替换原"逐级 HasAnyACL + FindByID"的 2N 次查询。
func (s *PermissionService) findNearestACLNode(ctx context.Context, node *models.Node) (int64, bool, error) {
	const maxDepth = 64 // 防止异常循环
	m, err := s.nodeRepo.FindNearestACLAncestors(ctx, []int64{node.ID}, maxDepth)
	if err != nil {
		return 0, false, fmt.Errorf("permission: find nearest ACL node=%d: %w", node.ID, err)
	}
	id, ok := m[node.ID]
	return id, ok, nil
}

// ============================================================================
// EffectivePermForNodes — 批量有效权限计算(列表场景优化)
// ============================================================================

// maxACLSearchDepth findNearestACLNode 使用的父链最大深度。
const maxACLSearchDepth = 64

// EffectivePermForNodes 批量计算多个节点的有效权限掩码。
// 语义与逐个调用 EffectivePerm 完全一致(逐节点就近 ACL + 用户/组 ACL 并集),
// 但将父链查找合并为一条递归 CTE 查询,并对相同最近 ACL 节点的兄弟节点
// 复用同一次用户/组 ACL 查询,消除目录列表场景的 N+1。
// 权限缓存(Redis)逻辑与 EffectivePerm 保持一致:命中直接复用,计算后回写。
func (s *PermissionService) EffectivePermForNodes(ctx context.Context, user *UserContext, nodes []*models.Node) (map[int64]int, error) {
	result := make(map[int64]int, len(nodes))
	if len(nodes) == 0 {
		return result, nil
	}

	allPerms := PermRead | PermWrite | PermDelete | PermShare | PermUpload | PermDownload

	// admin 全权限(应用密码限域优先于短路)
	if user.Role == "admin" {
		for _, n := range nodes {
			if !pathAllowed(ctx, n.Path) {
				result[n.ID] = 0
				continue
			}
			result[n.ID] = allPerms
		}
		return result, nil
	}

	// 第一轮:应用密码限域 / owner 全权限 / 缓存命中直接复用;剩余节点收集待计算
	need := make([]*models.Node, 0, len(nodes))
	for _, n := range nodes {
		if !pathAllowed(ctx, n.Path) {
			result[n.ID] = 0
			continue
		}
		if n.OwnerID == user.UserID {
			result[n.ID] = allPerms
			continue
		}
		if s.redis != nil {
			if perm, ok := s.getCachedPerm(ctx, user.UserID, n.Path); ok {
				result[n.ID] = perm
				continue
			}
		}
		need = append(need, n)
	}
	if len(need) == 0 {
		return result, nil
	}

	// 第二轮:一条 CTE 批量解析每个节点的最近 ACL 祖先
	ids := make([]int64, 0, len(need))
	for _, n := range need {
		ids = append(ids, n.ID)
	}
	nearest, err := s.nodeRepo.FindNearestACLAncestors(ctx, ids, maxACLSearchDepth)
	if err != nil {
		return nil, fmt.Errorf("permission: batch find nearest ACL: %w", err)
	}

	// 无 ACL 祖先的节点:权限 0,写缓存
	groupedByACL := make(map[int64][]*models.Node)
	for _, n := range need {
		aclNodeID, ok := nearest[n.ID]
		if !ok {
			result[n.ID] = 0
			if s.redis != nil {
				s.setCachedPerm(ctx, user.UserID, n.Path, 0)
			}
			continue
		}
		groupedByACL[aclNodeID] = append(groupedByACL[aclNodeID], n)
	}
	if len(groupedByACL) == 0 {
		return result, nil
	}

	// 第三轮:每个最近 ACL 节点只查一次用户组 + 用户级/组级 ACL,
	// 同一 ACL 节点下的所有兄弟节点复用结果
	groupIDs, err := s.getUserGroups(ctx, user.UserID)
	if err != nil {
		return nil, fmt.Errorf("permission: get user groups: %w", err)
	}
	for aclNodeID, ns := range groupedByACL {
		perm := 0

		// ACL 挂载点的属主对本子树全权限:与 EffectivePerm 的短路保持一致,
		// 否则列表展示与逐项校验会出现口径差(列表显示无权限、操作却放行)。
		if aclNode, nerr := s.nodeRepo.FindByID(ctx, aclNodeID); nerr == nil && aclNode != nil && aclNode.OwnerID == user.UserID {
			for _, n := range ns {
				result[n.ID] = allPerms
				if s.redis != nil {
					s.setCachedPerm(ctx, user.UserID, n.Path, allPerms)
				}
			}
			continue
		}

		userACL, err := s.aclRepo.FindUserACL(ctx, aclNodeID, user.UserID)
		if err == nil && userACL != nil {
			perm |= int(userACL.Perm)
		}

		if len(groupIDs) > 0 {
			groupACLs, err := s.aclRepo.FindGroupACLs(ctx, aclNodeID, groupIDs)
			if err != nil {
				return nil, fmt.Errorf("permission: find group ACLs: %w", err)
			}
			for _, ga := range groupACLs {
				perm |= int(ga.Perm)
			}
		}

		for _, n := range ns {
			result[n.ID] = perm
			if s.redis != nil {
				s.setCachedPerm(ctx, user.UserID, n.Path, perm)
			}
		}
	}

	return result, nil
}

// ============================================================================
// 用户组获取(带缓存)
// ============================================================================

// userGroupCacheTTL 是"用户-组"归属缓存的有效期。
// 组成员变更频率低,使用较短 TTL 兜底,替代原先"每次文件操作清空全部组缓存"
// 的做法(后者语义错误:ACL 变更不影响组成员归属,却把热路径放大为全键空间 SCAN)。
const userGroupCacheTTL = 60 * time.Second

// getUserGroups 获取用户所属的所有组 ID。
// 结果缓存在 Redis 中(TTL 见 userGroupCacheTTL)。
func (s *PermissionService) getUserGroups(ctx context.Context, userID int64) ([]int64, error) {
	// 尝试从缓存读取
	if s.redis != nil {
		key := cache.UserGroupIDsKey(userID)
		if val, err := s.redis.Get(ctx, key); err == nil {
			return parseGroupIDs(val)
		}
	}

	// 从 DB 查询
	groupIDs, err := s.groupRepo.FindGroupIDsByUserID(ctx, userID)
	if err != nil {
		return nil, err
	}

	// 缓存
	if s.redis != nil {
		key := cache.UserGroupIDsKey(userID)
		_ = s.redis.Set(ctx, key, joinGroupIDs(groupIDs), userGroupCacheTTL)
	}

	return groupIDs, nil
}

// ============================================================================
// 权限缓存
// ============================================================================

// permCacheKey 构造权限缓存 key: scloud:perm:<userID>:<path>
func permCacheKey(userID int64, path string) string {
	return cache.UserPermCacheKey(userID, path)
}

// getCachedPerm 从缓存读取权限掩码。ok=false 表示缓存未命中。
func (s *PermissionService) getCachedPerm(ctx context.Context, userID int64, path string) (int, bool) {
	key := permCacheKey(userID, path)
	val, err := s.redis.Get(ctx, key)
	if err != nil {
		return 0, false
	}
	perm, err := strconv.Atoi(val)
	if err != nil {
		return 0, false
	}
	return perm, true
}

// setCachedPerm 写入权限缓存。
func (s *PermissionService) setCachedPerm(ctx context.Context, userID int64, path string, perm int) {
	key := permCacheKey(userID, path)
	if err := s.redis.Set(ctx, key, perm, s.cacheTTL); err != nil {
		logger.Warn("permission: cache set failed",
			zap.String("key", key),
			zap.Error(err))
	}
}

// InvalidateSubtree 失效指定路径及其所有子路径的权限缓存,并广播索引脏标记。
// 在 ACL 变更 / 移动 / 重命名 / 删除 / 建目录时调用。
// 使用 Redis SCAN 模式匹配并批量删除。
//
// 索引脏标记:上述事件都会使独立索引进程里的文档失真 ——
//   - ACL 变更:文档的 groupIds/userIds 不再反映真实可见性;
//   - 重命名/移动:子树 path 经裸 SQL 批量改写,不触发 updated_at,
//     增量同步(updated_at/deleted_at 驱动)永远看不到这批变更。
//   - 删除/建目录:增量同步本身可覆盖(deleted_at / created updated_at),
//     多余的重同步幂等,代价可忽略。
//
// 信号丢失只影响生效时延,重同步幂等(见 pkg/indexsignal 包注释)。
//
// 注意:路径中的 Redis glob 元字符(*, ?, [, ])会被转义,避免误匹配。
//
// 性能与正确性修复:
//   - 权限缓存 key 形如 scloud:perm:<userID>:<path>,原模式用 `*` 匹配 userID,
//     而 Redis glob 的 `*` 会跨越 `/`,会把路径以 <path> 收尾的无关 key
//     (如 `/x/<path>`)一并删除。改用 `[0-9]*` 精确匹配数字 userID,消除跨段误删。
//   - 不再无差别清空 scloud:perm:groups:*:ACL/路径变更并不改变"用户-组"归属,
//     清空全部组缓存既语义错误,又把 rename/move/delete 热路径放大为一次全键空间
//     SCAN。组缓存改由 userGroupCacheTTL 短 TTL 兜底。
func (s *PermissionService) InvalidateSubtree(ctx context.Context, path string) {
	if s.redis == nil {
		return
	}

	// 广播索引脏标记(尽力而为,失败仅记日志)。
	indexsignal.MarkSubtree(ctx, s.redis, path)

	// 转义路径中的 glob 元字符,防止 SCAN 模式匹配时误匹配
	escapedPath := escapeGlob(path)

	// 构造两个匹配模式(userID 用 [0-9]* 精确匹配,避免 `*` 跨越 `/`):
	// 1. 精确匹配该路径: scloud:perm:[0-9]*:<path>
	// 2. 匹配所有子路径: scloud:perm:[0-9]*:<path>/*
	patterns := []string{
		fmt.Sprintf("%s:[0-9]*:%s", cache.KeyUserPerms, escapedPath),
		fmt.Sprintf("%s:[0-9]*:%s/*", cache.KeyUserPerms, escapedPath),
	}

	for _, pattern := range patterns {
		s.scanAndDelete(ctx, pattern)
	}
}

// InvalidateUserPerms 清除某用户的全部有效权限缓存与"用户-组"归属缓存。
//
// 用于"用户与组的隶属关系发生变化"的场景:成员退出组、组被删除。
// 这类变更不改变任何 sc_acl_* 行,却会让该用户已缓存的权限掩码整体失真,
// 因此 InvalidateSubtree(按路径失效)不适用,必须按用户维度整体吊销。
//
// 不这样做的话,撤权动作要等 perm cacheTTL(5 分钟)自然过期才生效 ——
// 而组权限恰恰是"加入组即获得一批目录访问权"的授予路径,撤销同样必须即时。
func (s *PermissionService) InvalidateUserPerms(ctx context.Context, userID int64) {
	if s.redis == nil {
		return
	}
	if _, err := s.redis.Del(ctx, cache.UserGroupIDsKey(userID)); err != nil {
		logger.Warn("permission: user group cache del failed",
			zap.Int64("user_id", userID), zap.Error(err))
	}
	s.scanAndDelete(ctx, cache.UserPermsPattern(userID))
}

// escapeGlob 转义 Redis glob 模式中的元字符(*, ?, [, ], \),
// 使其在 SCAN MATCH 中作为普通字符匹配。
func escapeGlob(s string) string {
	var b strings.Builder
	for _, c := range s {
		switch c {
		case '*', '?', '[', ']', '\\':
			b.WriteByte('\\')
		}
		b.WriteRune(c)
	}
	return b.String()
}

// scanAndDelete 删除匹配 pattern 的权限缓存 key。
// SCAN 游标 + 分批 Del 的实现收口在 cache.Redis.DeleteByPattern。
func (s *PermissionService) scanAndDelete(ctx context.Context, pattern string) {
	if _, err := s.redis.DeleteByPattern(ctx, pattern); err != nil {
		logger.Warn("permission: cache pattern del failed",
			zap.String("pattern", pattern),
			zap.Error(err))
	}
}

// ============================================================================
// 管理接口 — ACL 设置与删除
// ============================================================================

// invalidateACLCache 按节点 ID 解析路径后失效对应路径子树的权限缓存。
func (s *PermissionService) invalidateACLCache(ctx context.Context, nodeID int64) {
	if s.redis == nil {
		return
	}
	node, err := s.nodeRepo.FindByID(ctx, nodeID)
	if err != nil || node == nil {
		logger.Warn("permission: invalidate cache find node failed",
			zap.Int64("node_id", nodeID), zap.Error(err))
		// 拿不到节点路径时无法按子树精确失效:退化为清空全部权限缓存。
		// 宁可让所有用户重算一次(5min TTL),也不能让撤权后的旧掩码继续生效。
		s.InvalidateAll(ctx)
		return
	}
	s.InvalidateSubtree(ctx, node.Path)
}

// InvalidateAll 清空全部有效权限缓存（拿不到节点路径时的降级手段）。
func (s *PermissionService) InvalidateAll(ctx context.Context) {
	if s.redis == nil {
		return
	}
	s.scanAndDelete(ctx, fmt.Sprintf("%s:[0-9]*:*", cache.KeyUserPerms))
}

// SetUserACL 设置用户级 ACL,并失效相关缓存。
// 仅管理员或目录 owner 可调用(handler 层做角色校验)。
//
// 主键必须由调用方显式生成(sc_acl_users.id 无 default/sequence):
// GORM 对单一整型主键默认按"自增列"处理,会把它从 INSERT 列中剔除并依赖数据库
// 生成值 —— 在 PostgreSQL(BIGINT PRIMARY KEY,无 sequence)上会直接
// not-null 违约,导致"授权/共享"接口全部 500。SQLite 因列类型宽松恰好掩盖了该问题,
// 故与 user_service 建家目录 ACL 的写法保持一致,统一显式赋雪花 ID。
func (s *PermissionService) SetUserACL(ctx context.Context, nodeID int64, userID int64, perm int16) error {
	aclID, err := id.Next()
	if err != nil {
		return fmt.Errorf("permission: SetUserACL generate id: %w", err)
	}
	acl := &models.ACLUser{
		ID:     aclID,
		NodeID: nodeID,
		UserID: userID,
		Perm:   perm,
	}
	if err := s.aclRepo.SetUserACL(ctx, acl); err != nil {
		return fmt.Errorf("permission: SetUserACL: %w", err)
	}
	s.invalidateACLCache(ctx, nodeID)
	return nil
}

// SetGroupACL 设置组级 ACL,并失效相关缓存。
// 主键显式生成的理由同 SetUserACL。
func (s *PermissionService) SetGroupACL(ctx context.Context, nodeID int64, groupID int64, perm int16) error {
	aclID, err := id.Next()
	if err != nil {
		return fmt.Errorf("permission: SetGroupACL generate id: %w", err)
	}
	acl := &models.ACLGroup{
		ID:      aclID,
		NodeID:  nodeID,
		GroupID: groupID,
		Perm:    perm,
	}
	if err := s.aclRepo.SetGroupACL(ctx, acl); err != nil {
		return fmt.Errorf("permission: SetGroupACL: %w", err)
	}
	s.invalidateACLCache(ctx, nodeID)
	return nil
}

// DeleteUserACL 删除用户级 ACL,并失效对应路径子树的权限缓存。
func (s *PermissionService) DeleteUserACL(ctx context.Context, nodeID, userID int64) error {
	if err := s.aclRepo.DeleteUserACL(ctx, nodeID, userID); err != nil {
		return fmt.Errorf("permission: DeleteUserACL: %w", err)
	}
	s.invalidateACLCache(ctx, nodeID)
	return nil
}

// DeleteGroupACL 删除组级 ACL,并失效对应路径子树的权限缓存。
func (s *PermissionService) DeleteGroupACL(ctx context.Context, nodeID, groupID int64) error {
	if err := s.aclRepo.DeleteGroupACL(ctx, nodeID, groupID); err != nil {
		return fmt.Errorf("permission: DeleteGroupACL: %w", err)
	}
	s.invalidateACLCache(ctx, nodeID)
	return nil
}

// InvalidateCacheByPath 失效指定路径的权限缓存(含子树)。
// 供 FileService / OperationService 在路径变更后调用。
func (s *PermissionService) InvalidateCacheByPath(ctx context.Context, path string) {
	s.InvalidateSubtree(ctx, path)
}

// ============================================================================
// 对外管理 API — 以虚拟路径为入参的 ACL 增删改查
// ============================================================================
//
// 本段是 sc_acl_users / sc_acl_groups 唯一的外部写入口。此前 SetUserACL 等方法
// 只有 user_service 在"注册成功后给自己家目录授权"这一处调用,权限模型虽完整
// 但无法运维:没有端点能把某个目录授予他人,于是任何非 owner 的有效权限恒为 0,
// 共享空间(/shared)、组体系全部形同虚设。
//
// 授权判定(object = 被授权的节点,folder = 操作者):
//   - admin:可管理任意节点;
//   - 节点 owner:可管理自己拥有的节点;
//   - 其余:拒绝。
//
// 每次写入后由底层 Set*ACL / Delete*ACL 触发 InvalidateSubtree,使该子树的
// 权限缓存立即失效(见各方法内的注释)。

// AllPerms 是全权限位组合,用于校验传入的 perm 掩码不越界。
const AllPerms = PermRead | PermWrite | PermDelete | PermShare | PermUpload | PermDownload

// principalSearchMinKeyword 授权目标检索要求的最小关键字长度(字符数)。
// 低于该长度直接返回空集,作为用户枚举的抑制门槛。
const principalSearchMinKeyword = 2

// NodeACLEntry 单条 ACL 条目(用户级或组级),含便于前端展示的名称。
//
// ID 一律以十进制字符串序列化:主键是 Snowflake(41 位毫秒时间戳,左移 22 位),
// 当前量级约 9e16,已超出 JS Number 的安全整数上限 2^53≈9e15。以 JSON 数字下发
// 会让前端在 JSON.parse 阶段就丢精度,拿回一个"看着像 ID 但不存在"的值,
// 后续按该 ID 撤销授权会静默失败或误伤同前缀的其他主体。
// 项目内 DTO 统一遵循此约定(见 response.FileNodeDTO.OwnerID)。
type NodeACLEntry struct {
	SubjectID string `json:"id"`      // 用户 ID 或组 ID(十进制字符串)
	Name      string `json:"name"`    // 用户名 / 组名
	IsGroup   bool   `json:"isGroup"` // true = 组级 ACL,false = 用户级
	Perm      int    `json:"perm"`    // 权限位掩码
	Exists    bool   `json:"exists"`  // 主体是否仍存在(主体被删除后此处为 false)
}

// NodeACLResult 节点 ACL 列表结果。
type NodeACLResult struct {
	Path      string          `json:"path"`      // 规范化后的节点路径
	NodeID    string          `json:"nodeId"`    // 节点 ID(十进制字符串,同 NodeACLEntry.SubjectID)
	OwnerID   string          `json:"ownerId"`   // 节点属主 ID(十进制字符串)
	Effective int             `json:"effective"` // 操作者对该节点的有效权限(含 owner/admin 全权限)
	Entries   []*NodeACLEntry `json:"entries"`   // ACL 条目(用户级在前,组级在后)
}

// manageableNode 解析路径并校验操作者是否有权管理该节点的 ACL。
// 返回目标节点,或 *response.ApiError 表示无权/不存在。
func (s *PermissionService) manageableNode(ctx context.Context, caller *UserContext, path string) (*models.Node, error) {
	if caller == nil || caller.UserID == 0 {
		return nil, response.ErrUnauthorized
	}
	p := pkgpath.Normalize(path)

	node, err := s.nodeRepo.FindByPath(ctx, p)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrNotFound
		}
		return nil, fmt.Errorf("permission: find node %s: %w", p, err)
	}
	if node == nil {
		return nil, response.ErrNotFound
	}

	// admin 与 owner 可管理
	if caller.Role == "admin" || node.OwnerID == caller.UserID {
		return node, nil
	}
	return nil, response.ErrNoPermission
}

// validatePermMask 校验权限位掩码合法。
//
// perm == 0 允许(表示"显式无权限",用于覆盖更深层的授予),但不能出现
// AllPerms 之外的位。
func validatePermMask(perm int) error {
	if perm < 0 || (perm & ^AllPerms) != 0 {
		return response.NewApiError(response.ErrCodeParamInvalid,
			fmt.Sprintf("perm 只能包含读/写/删/分享/上传/下载位(1/2/4/8/16/32),当前值 %d 越界", perm))
	}
	return nil
}

// ListACLsOnPath 列出节点上的全部 ACL 条目。
// 需要 admin 或节点 owner 身份。
func (s *PermissionService) ListACLsOnPath(ctx context.Context, caller *UserContext, path string) (*NodeACLResult, error) {
	node, err := s.manageableNode(ctx, caller, path)
	if err != nil {
		return nil, err
	}

	userACLs, err := s.aclRepo.ListUserACLs(ctx, node.ID)
	if err != nil {
		return nil, fmt.Errorf("permission: list user acls: %w", err)
	}
	groupACLs, err := s.aclRepo.ListGroupACLs(ctx, node.ID)
	if err != nil {
		return nil, fmt.Errorf("permission: list group acls: %w", err)
	}

	entries := make([]*NodeACLEntry, 0, len(userACLs)+len(groupACLs))
	for _, a := range userACLs {
		e := &NodeACLEntry{
			SubjectID: strconv.FormatInt(a.UserID, 10),
			Perm:      int(a.Perm),
			IsGroup:   false,
		}
		if s.userRepo != nil {
			if u, uerr := s.userRepo.FindByID(ctx, a.UserID); uerr == nil && u != nil {
				e.Name = u.Username
				e.Exists = true
			}
		}
		entries = append(entries, e)
	}
	for _, a := range groupACLs {
		e := &NodeACLEntry{
			SubjectID: strconv.FormatInt(a.GroupID, 10),
			Perm:      int(a.Perm),
			IsGroup:   true,
		}
		if s.groupRepo != nil {
			if g, gerr := s.groupRepo.FindByID(ctx, a.GroupID); gerr == nil && g != nil {
				e.Name = g.Name
				e.Exists = true
			}
		}
		entries = append(entries, e)
	}

	effective, err := s.EffectivePerm(ctx, caller, node.Path)
	if err != nil {
		return nil, err
	}

	return &NodeACLResult{
		Path:      node.Path,
		NodeID:    strconv.FormatInt(node.ID, 10),
		OwnerID:   strconv.FormatInt(node.OwnerID, 10),
		Effective: effective,
		Entries:   entries,
	}, nil
}

// SetUserACLOnPath 在指定路径上为用户设置权限位(upsert)。
// 需要 admin 或节点 owner 身份。
func (s *PermissionService) SetUserACLOnPath(ctx context.Context, caller *UserContext, path string, targetUserID int64, perm int) error {
	node, err := s.manageableNode(ctx, caller, path)
	if err != nil {
		return err
	}
	// ACL 只挂目录:文件节点上的 ACL 会让「最近 ACL 祖先」把节点自身当成
	// 授权来源,目录授权撤销后文件仍能放行,破坏默认拒绝模型。
	if !node.IsDir {
		return response.NewApiError(response.ErrCodeParamInvalid, "ACL 只能设置在目录节点上")
	}
	if err := validatePermMask(perm); err != nil {
		return err
	}
	if s.userRepo != nil {
		u, uerr := s.userRepo.FindByID(ctx, targetUserID)
		if uerr != nil || u == nil {
			return response.NewApiError(response.ErrCodeParamInvalid, "目标用户不存在")
		}
	}
	// 团队空间边界:禁止成员把空间内的文件/目录共享给空间外用户。
	// 仅 admin 可越过此限制(管理员受信任,负责空间治理)。
	if err := s.enforceTeamSpaceBoundary(ctx, caller, node, targetUserID, false); err != nil {
		return err
	}
	if err := s.SetUserACL(ctx, node.ID, targetUserID, int16(perm)); err != nil {
		return err
	}
	// 降为无写权限时立即踢掉其协作会话;提权不必踢人(重连即可升级角色)。
	if perm&PermWrite == 0 {
		s.recordOfficeRevoke(ctx, targetUserID)
	}
	return nil
}

// DeleteUserACLOnPath 删除指定路径上的用户级 ACL。
func (s *PermissionService) DeleteUserACLOnPath(ctx context.Context, caller *UserContext, path string, targetUserID int64) error {
	node, err := s.manageableNode(ctx, caller, path)
	if err != nil {
		return err
	}
	if err := s.DeleteUserACL(ctx, node.ID, targetUserID); err != nil {
		return err
	}
	s.recordOfficeRevoke(ctx, targetUserID)
	return nil
}

// SetGroupACLOnPath 在指定路径上为用户组设置权限位(upsert)。
func (s *PermissionService) SetGroupACLOnPath(ctx context.Context, caller *UserContext, path string, groupID int64, perm int) error {
	node, err := s.manageableNode(ctx, caller, path)
	if err != nil {
		return err
	}
	// 与用户级 ACL 同口径:只允许目录节点,避免文件级 ACL 打破默认拒绝。
	if !node.IsDir {
		return response.NewApiError(response.ErrCodeParamInvalid, "ACL 只能设置在目录节点上")
	}
	if err := validatePermMask(perm); err != nil {
		return err
	}
	if s.groupRepo != nil {
		g, gerr := s.groupRepo.FindByID(ctx, groupID)
		if gerr != nil || g == nil {
			return response.NewApiError(response.ErrCodeParamInvalid, "目标用户组不存在")
		}
	}
	// 团队空间边界:空间内节点禁止向用户组授予权限(用户组可能含空间外成员,
	// 会造成越界共享)。仅 admin 可越过此限制。
	if err := s.enforceTeamSpaceBoundary(ctx, caller, node, 0, true); err != nil {
		return err
	}
	if err := s.SetGroupACL(ctx, node.ID, groupID, int16(perm)); err != nil {
		return err
	}
	// 组降为无写权限:展开成员并逐个撤销协作会话。
	if perm&PermWrite == 0 {
		s.recordOfficeRevokeGroup(ctx, groupID)
	}
	return nil
}

// enforceTeamSpaceBoundary 团队空间 ACL 边界校验。
//
// 背景:团队空间内的节点其 OwnerID 是上传/创建的成员本人,而 manageableNode 把
// "节点属主"等同于"可管理 ACL",于是成员可把空间内节点开放给任意第三方(含
// 非空间成员),破坏团队空间成员名单边界。
//
// 规则:
//   - teamSpaceRepo 未注入或调用者为 admin → 跳过(admin 受信任,负责空间治理);
//   - 节点不在团队空间内(/shared/<name>...) → 跳过(个人空间节点 owner 可自由授权);
//   - 对团队空间节点:
//   - 用户授权(isGroup=false):被授权人必须是该空间成员,否则拒绝;
//   - 组授权(isGroup=true):一律拒绝(用户组可能含空间外成员,避免越界共享)。
func (s *PermissionService) enforceTeamSpaceBoundary(ctx context.Context, caller *UserContext, node *models.Node, targetUserID int64, isGroup bool) error {
	if s.teamSpaceRepo == nil || caller == nil || caller.Role == "admin" {
		return nil
	}
	name, ok := teamSpaceNameOf(node.Path)
	if !ok {
		return nil
	}
	if isGroup {
		return response.NewApiError(response.ErrCodeNoPermission, "团队空间内不可向用户组授予权限(请通过空间成员管理)")
	}
	ts, err := s.teamSpaceRepo.FindByName(ctx, name)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.NewApiError(response.ErrCodeNoPermission, "团队空间不存在")
		}
		return fmt.Errorf("permission: find team space %s: %w", name, err)
	}
	isMember, err := s.teamSpaceRepo.IsMember(ctx, ts.ID, targetUserID)
	if err != nil {
		return fmt.Errorf("permission: check team space membership: %w", err)
	}
	if !isMember {
		return response.NewApiError(response.ErrCodeNoPermission, "不能将团队空间内的文件共享给空间外用户")
	}
	return nil
}

// TeamSpaceOp 标识触发团队空间边界校验的动作种类。
// 不同动作对"节点属主(普通成员)是否可对自己内容执行"的口径不同:
//   - Rename:成员可重命名自己上传的内容,但不可重命名他人内容;
//   - Share :公开链接天然越界,即便内容属主是本人,普通成员也不得生成
//     (否则等于把团队空间内容以"所有人可访问"的形式发出,违背成员名单边界);
//   - Copy  :复制到空间之外等同数据外带,即便内容属主是本人也不得,除非
//     目标仍在同一空间(空间内协作)。
type TeamSpaceOp int

const (
	TeamSpaceOpRename TeamSpaceOp = iota
	TeamSpaceOpShare
	TeamSpaceOpCopy
)

// CheckTeamSpaceContentBoundary 团队空间"内容处置"边界校验。
//
// enforceTeamSpaceBoundary 只约束了"在节点上设置 ACL"(授权给他人)。但团队空间
// 内的内容还能通过其它动作流到成员名单之外,或越过 ACL 处置他人内容:
//   - 创建公开分享链接:链接可被空间外任何人访问,等于直接越过成员名单边界;
//   - 重命名他人节点:成员默认掩码含 Write 位,但不含"处置他人文件"语义;
//   - 把空间子树复制到空间之外:副本属主改写为操作者,等同数据外带。
//
// 规则(admin 与空间属主不受任何限制,负责空间治理):
//   - 节点不在团队空间内 → 放行(个人空间节点属主可自由处置);
//   - Rename:仅节点属主可重命名自己上传的内容(他人内容仍需 Owner/Admin);
//   - Copy  :目标仍在同一空间内放行,复制到空间之外一律拒绝(无属主例外);
//   - Share :一律拒绝(公开链接对所有人开放,属主本人也不例外)。
//
// dstPath 传空表示无"目标"(如分享/重命名)。nodeOwnerID 用于 Rename 的
// "处置自己内容"短路,调用方需先 FindByPath 取回节点后传入;传 0 时该项不生效。
func (s *PermissionService) CheckTeamSpaceContentBoundary(ctx context.Context, caller *UserContext, path, dstPath string, nodeOwnerID int64, op TeamSpaceOp) error {
	if s.teamSpaceRepo == nil || caller == nil || caller.Role == "admin" {
		return nil
	}
	path = pkgpath.Normalize(path)
	name, ok := teamSpaceNameOf(path)
	if !ok {
		return nil // 非团队空间节点:个人空间按属主自由处置
	}
	ts, err := s.teamSpaceRepo.FindByName(ctx, name)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil // 空间已删除:退化为普通 /shared 节点,不再套用边界
		}
		return fmt.Errorf("permission: find team space %s: %w", name, err)
	}
	// 空间属主:负责空间治理,不受限。
	if ts.OwnerID == caller.UserID {
		return nil
	}
	switch op {
	case TeamSpaceOpRename:
		// 仅允许处置自己上传的内容,他人内容仍需 Owner/Admin 处置。
		if nodeOwnerID == caller.UserID {
			return nil
		}
	case TeamSpaceOpCopy:
		// 目标仍在同一空间内(空间内协作)放行;复制到空间之外一律拒绝。
		if dstPath != "" {
			if dstName, ok2 := teamSpaceNameOf(pkgpath.Normalize(dstPath)); ok2 && dstName == name {
				return nil
			}
		}
		return response.NewApiError(response.ErrCodeNoPermission, "团队空间内的内容不可带出空间")
	}
	// Share 与未放行分支:拒绝。
	return response.NewApiError(response.ErrCodeNoPermission,
		"团队空间内的内容不可对外分享、重命名他人文件或带出空间")
}

// DeleteGroupACLOnPath 删除指定路径上的组级 ACL。
func (s *PermissionService) DeleteGroupACLOnPath(ctx context.Context, caller *UserContext, path string, groupID int64) error {
	node, err := s.manageableNode(ctx, caller, path)
	if err != nil {
		return err
	}
	if err := s.DeleteGroupACL(ctx, node.ID, groupID); err != nil {
		return err
	}
	s.recordOfficeRevokeGroup(ctx, groupID)
	return nil
}

// SearchUsers 按关键字检索可作为授权目标的用户。
//
// 这是授权 UI 的候选列表接口。仅返回 id / username / nickname 三个公开标识,
// 不含邮箱、配额、状态等字段——调用方必须已是登录用户,但该信息面仍需最小化。
//
// 关键字要求至少 2 个字符:该接口对任意登录用户开放(目录 owner 授权自己文件时
// 也要用),不设门槛就会变成一个低阻力的全站用户名枚举端点。
// limit 由调用方与常量共同限定上限。
func (s *PermissionService) SearchUsers(ctx context.Context, keyword string, limit int) ([]NodeACLSubject, error) {
	if s.userRepo == nil {
		return nil, response.NewApiError(response.ErrCodeNoPermission, "用户检索不可用")
	}
	kw := strings.TrimSpace(keyword)
	// 关键字过短时返回空集而非报错:避免前端每次敲第一个字符就弹错误提示。
	if utf8.RuneCountInString(kw) < principalSearchMinKeyword {
		return []NodeACLSubject{}, nil
	}
	if limit <= 0 {
		limit = 20
	}
	if limit > 50 {
		limit = 50
	}

	users, err := s.userRepo.SearchByKeyword(ctx, kw, limit)
	if err != nil {
		return nil, fmt.Errorf("permission: search users: %w", err)
	}

	out := make([]NodeACLSubject, 0, len(users))
	for _, u := range users {
		item := NodeACLSubject{ID: strconv.FormatInt(u.ID, 10), Name: u.Username}
		if u.Nickname != nil && *u.Nickname != "" {
			item.Nickname = *u.Nickname
		}
		out = append(out, item)
	}
	return out, nil
}

// ListGroups 列出可作为授权目标的用户组。
func (s *PermissionService) ListGroups(ctx context.Context) ([]NodeACLSubject, error) {
	if s.groupRepo == nil {
		return nil, response.NewApiError(response.ErrCodeNoPermission, "用户组检索不可用")
	}
	groups, err := s.groupRepo.FindAll(ctx)
	if err != nil {
		return nil, fmt.Errorf("permission: list groups: %w", err)
	}
	out := make([]NodeACLSubject, 0, len(groups))
	for _, g := range groups {
		out = append(out, NodeACLSubject{ID: strconv.FormatInt(g.ID, 10), Name: g.Name})
	}
	return out, nil
}

// ListGroupsForUser 列出可作为授权目标的用户组(按调用者身份收敛)。
//
// 与 ListGroups(全量)的区别:
//   - admin    → 全量:管理后台需要给任意组授权;
//   - 普通用户 → 仅自己所属的组。
//
// 组名单看不算机密,但全量枚举等于把组织架构(部门名/项目名)对任意登录用户公开;
// 而授权者真正用得上的只是自己所在的组,多出来的部分纯粹是暴露面。
// 因此按成员身份收敛:既满足"给同事所在的组授权",也不再无条件广播全部组名。
func (s *PermissionService) ListGroupsForUser(ctx context.Context, user *UserContext) ([]NodeACLSubject, error) {
	if s.groupRepo == nil {
		return nil, response.NewApiError(response.ErrCodeNoPermission, "用户组检索不可用")
	}
	if user == nil {
		return nil, response.NewApiError(response.ErrCodeUnauthorized, "未登录")
	}

	var (
		groups []*models.Group
		err    error
	)
	if user.Role == "admin" {
		groups, err = s.groupRepo.FindAll(ctx)
	} else {
		groups, err = s.groupRepo.FindGroupsByUserID(ctx, user.UserID)
	}
	if err != nil {
		return nil, fmt.Errorf("permission: list groups: %w", err)
	}
	out := make([]NodeACLSubject, 0, len(groups))
	for _, g := range groups {
		out = append(out, NodeACLSubject{ID: strconv.FormatInt(g.ID, 10), Name: g.Name})
	}
	return out, nil
}

// NodeACLSubject 可授权主体(用户或组)的最小标识。
// ID 为十进制字符串,理由见 NodeACLEntry 的注释(前端 JS 安全整数上限)。
type NodeACLSubject struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Nickname string `json:"nickname,omitempty"`
}

// ============================================================================
// 共享给我(授权目标反查)
// ============================================================================

// maxGrantedRoots "共享给我"一次返回的条目上限(超出截断并置 Truncated)。
const maxGrantedRoots = 200

// GrantedRoot 一条"被授予给我"的节点(共享给我的目录/文件)。
type GrantedRoot struct {
	Path      string `json:"path"`
	Name      string `json:"name"`
	IsDir     bool   `json:"isDir"`
	Perm      int    `json:"perm"`      // 我对该节点的有效权限(保证含 Read 位)
	OwnerID   string `json:"ownerId"`   // 节点属主(十进制字符串,同 NodeACLEntry.SubjectID)
	OwnerName string `json:"ownerName"` // 属主用户名(已删号等解析失败时为空串)
}

// GrantedRootsResult "共享给我"列表结果。
type GrantedRootsResult struct {
	Items     []*GrantedRoot `json:"items"`
	Truncated bool           `json:"truncated"` // 是否因超过 maxGrantedRoots 被截断
}

// ListGrantedRoots 列出"被显式授予 ACL 且当前可读"的节点,供"共享给我"页面展示。
//
// 语义:
//   - 数据源是"显式授予"的节点(用户级 ∪ 组级);由子树继承而间接可读的节点不在列;
//   - 仅保留对调用者有效权限含 Read 的节点(写/上传-only 的授予不可浏览,不展示);
//   - 属主是自己的节点排除(owner 天然全权限,不属于"共享给我"语义);
//   - 祖先与后代同时命中时折叠后代:从祖先进入后子节点权限照常生效,重复列出
//     会让列表随授权粒度膨胀;
//   - admin 同样只看到"被显式授予"的节点,不返回全库。
func (s *PermissionService) ListGrantedRoots(ctx context.Context, caller *UserContext) (*GrantedRootsResult, error) {
	if caller == nil || caller.UserID == 0 {
		return nil, response.ErrUnauthorized
	}
	if s.aclRepo == nil || s.nodeRepo == nil {
		return &GrantedRootsResult{Items: []*GrantedRoot{}}, nil
	}

	groupIDs, err := s.getUserGroups(ctx, caller.UserID)
	if err != nil {
		return nil, fmt.Errorf("permission: list granted roots: get user groups: %w", err)
	}
	nodeIDs, err := s.aclRepo.FindGrantedNodeIDs(ctx, caller.UserID, groupIDs)
	if err != nil {
		return nil, err
	}
	if len(nodeIDs) == 0 {
		return &GrantedRootsResult{Items: []*GrantedRoot{}}, nil
	}

	// 软删节点(回收站)不在默认作用域,FindByIDs 天然排除;不存在的 ID 静默跳过。
	nodes, err := s.nodeRepo.FindByIDs(ctx, nodeIDs)
	if err != nil {
		return nil, err
	}

	perms, err := s.EffectivePermForNodes(ctx, caller, nodes)
	if err != nil {
		return nil, err
	}

	// 属主名缓存:同一属主只解析一次。
	ownerNames := make(map[int64]string)

	items := make([]*GrantedRoot, 0, len(nodes))
	for _, n := range nodes {
		if n == nil || n.OwnerID == caller.UserID {
			continue
		}
		perm := perms[n.ID]
		if perm&PermRead == 0 {
			continue
		}
		name, ok := ownerNames[n.OwnerID]
		if !ok {
			if s.userRepo != nil {
				if u, uerr := s.userRepo.FindByID(ctx, n.OwnerID); uerr == nil && u != nil {
					name = u.Username
				}
			}
			ownerNames[n.OwnerID] = name
		}
		items = append(items, &GrantedRoot{
			Path:      n.Path,
			Name:      n.Name,
			IsDir:     n.IsDir,
			Perm:      perm,
			OwnerID:   strconv.FormatInt(n.OwnerID, 10),
			OwnerName: name,
		})
	}

	// 路径排序后折叠"祖先已命中"的后代:前缀路径字典序必然在前,
	// 只需与已保留项比较(数量 <= 200,平方级比较可接受)。
	sort.Slice(items, func(i, j int) bool { return items[i].Path < items[j].Path })
	kept := make([]*GrantedRoot, 0, len(items))
	for _, it := range items {
		shadowed := false
		for _, k := range kept {
			if strings.HasPrefix(it.Path, k.Path+"/") {
				shadowed = true
				break
			}
		}
		if !shadowed {
			kept = append(kept, it)
		}
	}

	truncated := false
	if len(kept) > maxGrantedRoots {
		kept = kept[:maxGrantedRoots]
		truncated = true
	}
	return &GrantedRootsResult{Items: kept, Truncated: truncated}, nil
}

// UsernameOf 尽力解析用户名(ACL 审计日志用);解析失败返回空串而非错误。
func (s *PermissionService) UsernameOf(ctx context.Context, userID int64) string {
	if s.userRepo == nil || userID == 0 {
		return ""
	}
	if u, err := s.userRepo.FindByID(ctx, userID); err == nil && u != nil {
		return u.Username
	}
	return ""
}

// ============================================================================
// 辅助函数
// ============================================================================

// parseGroupIDs 将逗号分隔的组 ID 字符串解析为切片。
func parseGroupIDs(s string) ([]int64, error) {
	if s == "" {
		return nil, nil
	}
	parts := strings.Split(s, ",")
	ids := make([]int64, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		id, err := strconv.ParseInt(p, 10, 64)
		if err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, nil
}

// joinGroupIDs 将组 ID 切片序列化为逗号分隔字符串。
func joinGroupIDs(ids []int64) string {
	if len(ids) == 0 {
		return ""
	}
	parts := make([]string, len(ids))
	for i, id := range ids {
		parts[i] = strconv.FormatInt(id, 10)
	}
	return strings.Join(parts, ",")
}
