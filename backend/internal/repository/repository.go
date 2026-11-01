// Package repository 定义所有数据访问层接口。
// 该文件只定义接口,不含实现。各 Agent 在自己的 *_repo.go 中实现。
//
// # 软删除模型规范(重要)
//
// 部分表(sc_nodes 等)使用 GORM 软删除(DeletedAt 字段)。查询该表时必须
// 明确选择以下两种语义之一,并在代码注释中写清:
//
//   - 默认 scope(过滤已删除):绝大多数业务查询(列目录、搜索、引用计数)使用。
//   - 显式 Unscoped(包含已删除):仅回收站、GC、审计、恢复等场景使用,
//     代表方法如 NodeRepository.FindByIDUnscoped / Restore / HardDelete。
//
// 新增查询前必须明确选择其一,不得默默依赖默认行为。
//
// # 事务传播现状与目标
//
// 事务通过 context 传递(WithTx / txFrom,见 node_repo.go),使同一 context 内
// 的 repo 方法自动复用事务句柄:
//
//   - 已接入 conn(ctx) 模式:node_repo、share_repo、user_repo、favorite_repo
//     (service 层通过 repository.WithTx(ctx, tx) 注入后自动生效)。
//   - 尚未接入:group_repo、session_repo、auth_provider_repo、app_password_repo、
//     external_identity_repo、user_app_repo、security_log_repo 等(仍直接使用
//     r.db.WithContext(ctx);其中 external_identity_repo / user_app_repo 的
//     多步写入已各自内部包事务)。
//
// 目标:所有 repo 统一改为 conn(ctx) 模式,使 service 层在
// db.Transaction(...) 内注入的 txCtx 对所有仓储生效。迁移方式固定(每方法
// 把 r.db.WithContext(ctx) 换成 r.conn(ctx),并新增 conn 辅助方法),
// 后续可按 repo 逐个迁移,行为等价(无事务时回退到基础连接)。
package repository

import (
	"context"
	"time"

	"scloud/internal/models"
)

// ListOptions 分页/排序选项,供列表查询方法使用。
type ListOptions struct {
	Page       int    // 页码,从 1 开始
	PageSize   int    // 每页条数
	Sort       string // 排序字段:name / size / updated_at
	Order      string // 排序方向:asc / desc
	View       string // 视图模式:list / grid
	ShowHidden bool   // 是否显示隐藏文件(以 . 开头的文件/目录)

	// UserFilter 管理端用户列表的筛选条件,仅 userRepository.FindAll 读取。
	// 嵌成子结构而非平铺到上面:本结构同时服务文件列表与用户列表,
	// 平铺会让"哪些字段属于谁"无从判断(file 侧早已无视 Sort 之外的多数字段)。
	UserFilter *UserFilter
}

// UserFilter 管理端用户列表的筛选条件。零值字段表示不筛选。
type UserFilter struct {
	// Keyword 模糊匹配 username / nickname / email(大小写不敏感)。
	Keyword string
	// Status 账号状态指针:1=正常 0=禁用。nil = 不限。
	// 用指针是因为 0 是有效取值,无法用零值表达"不过滤"。
	Status *int16
	// Role 角色:admin / user。空串 = 不限。
	Role string
	// CreatedFrom / CreatedTo 注册时间区间,左闭右开 [From, To)。nil = 不限。
	// CreatedTo 由调用方换算成"右端点后一天"的零点,以免需要 BETWEEN 的闭区间语义。
	CreatedFrom *time.Time
	CreatedTo   *time.Time
	// Frozen 冻结筛选维度:0=仅活跃(默认隐藏冻结) 1=含冻结 2=仅冻结。
	// 与 status(禁用)正交:冻结是软删除(可恢复),禁用是轻量开关。
	Frozen int8
}

// =============================================================================
// UserRepository — 用户数据访问接口
// =============================================================================

// UserRepository 对应 sc_users 表的 CRUD 接口。
type UserRepository interface {
	FindByID(ctx context.Context, id int64) (*models.User, error)
	FindByUsername(ctx context.Context, username string) (*models.User, error)
	FindByEmail(ctx context.Context, email string) (*models.User, error)
	FindAll(ctx context.Context, opts ListOptions) ([]*models.User, int64, error)
	// SearchByKeyword 按用户名/昵称关键字前缀检索用户(限 ACL 授权目标选择器使用)。
	// 仅返回 id / username / nickname 等公开标识,不含邮箱等敏感字段。
	SearchByKeyword(ctx context.Context, keyword string, limit int) ([]*models.User, error)
	Count(ctx context.Context) (int64, error)
	Create(ctx context.Context, u *models.User) error
	Update(ctx context.Context, u *models.User) error
	UpdateStatus(ctx context.Context, id int64, status int16) error
	UpdateQuota(ctx context.Context, id int64, quotaBytes int64) error
	UpdateRole(ctx context.Context, id int64, role string) error
	// UpdateAdminFields 在单条 UPDATE 中原子更新管理字段(status/quota_bytes/role),
	// 仅更新非 nil 的字段(nil 表示不修改),避免多次独立 UPDATE 的非原子性。
	UpdateAdminFields(ctx context.Context, id int64, status *int16, quotaBytes *int64, role *string) error
	// SoftDeleteUser 软删除(冻结)用户:置 frozen_at 时间戳,不删文件、不动分享。
	SoftDeleteUser(ctx context.Context, id int64, at time.Time) error
	// RestoreUser 恢复(解冻)用户:清空 frozen_at。
	RestoreUser(ctx context.Context, id int64) error
	IncrementUsedBytes(ctx context.Context, id int64, delta int64) error
	// TryIncreaseUsedBytes 原子条件增加已用空间:仅当配额充足(或限额为 0)时生效。
	// 返回是否生效(基于 RowsAffected),用于消除配额校验 TOCTOU。
	TryIncreaseUsedBytes(ctx context.Context, id int64, delta int64, quotaBytes int64) (bool, error)
}

// =============================================================================
// GroupRepository — 用户组数据访问接口
// =============================================================================

// GroupRepository 对应 sc_groups / sc_user_groups 表的 CRUD 接口。
type GroupRepository interface {
	FindByID(ctx context.Context, id int64) (*models.Group, error)
	FindByName(ctx context.Context, name string) (*models.Group, error)
	FindAll(ctx context.Context) ([]*models.Group, error)
	Create(ctx context.Context, g *models.Group) error
	Delete(ctx context.Context, id int64) error
	FindGroupsByUserID(ctx context.Context, userID int64) ([]*models.Group, error)
	FindGroupIDsByUserID(ctx context.Context, userID int64) ([]int64, error)
	AddUserToGroup(ctx context.Context, userID, groupID int64) error
	RemoveUserFromGroup(ctx context.Context, userID, groupID int64) error
	// FindMembers 分页查询组成员(含用户基础信息),keyword 模糊匹配 username/nickname
	// (keyword 为空表示不过滤)。page 从 1 开始,pageSize 默认 50、上限 500。
	FindMembers(ctx context.Context, groupID int64, page, pageSize int, keyword string) ([]*models.User, int64, error)
}

// =============================================================================
// TeamSpaceRepository — 团队空间数据访问接口
// =============================================================================

// TeamSpaceRepository 对应 sc_team_spaces / sc_team_space_members 表的 CRUD 接口。
// 成员管理范式与 GroupRepository 一致。
type TeamSpaceRepository interface {
	FindByID(ctx context.Context, id int64) (*models.TeamSpace, error)
	FindByName(ctx context.Context, name string) (*models.TeamSpace, error)
	FindAll(ctx context.Context) ([]*models.TeamSpace, error)
	Create(ctx context.Context, ts *models.TeamSpace) error
	Update(ctx context.Context, ts *models.TeamSpace) error
	// UpdateRootPath 单独更新空间根目录。根目录在创建期确定(见 CreateTeamSpace),
	// 与名称/描述的生命周期不同(改名不改目录),故不与 Update 合并。
	UpdateRootPath(ctx context.Context, id int64, rootPath string) error
	// FindByRootPath 按根目录路径查询团队空间(文件操作守卫用)。
	FindByRootPath(ctx context.Context, rootPath string) (*models.TeamSpace, error)
	Delete(ctx context.Context, id int64) error
	// SetMember 写入成员及其权限位掩码;已存在则更新掩码(upsert)。
	// 用 upsert 而非纯 insert:重复添加同一成员应刷新为最新掩码而不是撞主键报错。
	SetMember(ctx context.Context, userID, spaceID int64, perm int16) error
	RemoveUserFromSpace(ctx context.Context, userID, spaceID int64) error
	// FindMembers 分页查询成员(含用户基础信息),keyword 模糊匹配 username/nickname。
	FindMembers(ctx context.Context, spaceID int64, page, pageSize int, keyword string) ([]*models.User, int64, error)
	// FindMembersWithPerm 分页查询成员及其权限位掩码(摘除成员/删除空间时逐一回收 ACL 用)。
	FindMembersWithPerm(ctx context.Context, spaceID int64, page, pageSize int) ([]*models.TeamSpaceMember, error)
	// FindPermsByUserIDs 批量取指定成员在当前空间的权限位掩码(userID → perm)。
	// 与 FindMembers 分开:成员列表要 JOIN 用户表拿昵称,而权限位只需成员表一列,
	// 拆开后列表查询不必为了一个 SMALLINT 多扫一遍用户表。
	FindPermsByUserIDs(ctx context.Context, spaceID int64, userIDs []int64) (map[int64]int16, error)
	// CountMembersBySpaces 批量统计各空间的成员数(spaceID → count)。
	// 空间列表页展示成员数用,单条 GROUP BY 取代逐空间 COUNT。
	CountMembersBySpaces(ctx context.Context, spaceIDs []int64) (map[int64]int64, error)
	// FindSpacesByUser 查询指定用户作为成员所属的团队空间,并返回其在每个空间上的权限位掩码。
	// 成员视角列表(非管理员可见)用,只返回当前用户加入的空间。
	FindSpacesByUser(ctx context.Context, userID int64) ([]*models.TeamSpace, map[int64]int16, error)
	// IsMember 判断指定用户是否为某团队空间的成员。
	IsMember(ctx context.Context, spaceID, userID int64) (bool, error)
}

// =============================================================================
// NodeRepository — 文件节点数据访问接口
// =============================================================================

// NodeRepository 对应 sc_nodes 表的 CRUD 接口。
type NodeRepository interface {
	FindByID(ctx context.Context, id int64) (*models.Node, error)
	// FindByIDUnscoped 按 ID 查询节点,不过滤软删除行(回收站清理等场景使用)。
	FindByIDUnscoped(ctx context.Context, id int64) (*models.Node, error)
	FindByPath(ctx context.Context, path string) (*models.Node, error)
	FindByParent(ctx context.Context, parentID *int64, opts ListOptions) ([]*models.Node, int64, error)
	FindBySha256(ctx context.Context, sha256 string, storageID string) (*models.Node, error)
	FindChildrenDirs(ctx context.Context, parentID *int64) ([]*models.Node, error)
	HasChildDirsBatch(ctx context.Context, ids []int64) (map[int64]bool, error)
	FindByOwnerID(ctx context.Context, ownerID int64, opts ListOptions) ([]*models.Node, int64, error)
	// FindUpdatedSinceKeyset 以"updated_at + id"键集游标拉取 updated_at > since 的存活节点,
	// 供索引增量同步的"存活流"与全量重建使用。
	// 键集游标(而非 OFFSET)是必须的:同步期间的并发修改会使 OFFSET 分页漏行,
	// 而游标随后推进到本轮开始时间,漏掉的行将永久不再进入同步窗口。
	// afterUpdatedAt 传零值表示从头开始;返回空切片即本轮拉取结束。
	FindUpdatedSinceKeyset(ctx context.Context, since, afterUpdatedAt time.Time, afterID int64, limit int) ([]*models.Node, error)
	// FindDeletedSinceKeyset 以"deleted_at + id"键集游标拉取 since 之后被软删除的节点
	// (含 deleted_at 非空行),供索引增量同步的"删除流"使用。
	// 软删除不更新 updated_at,故删除流必须独立按 deleted_at 排序推进 ——
	// 与存活流合并成一条 OR 查询会让删除按其旧的 updated_at 排到已读位置而漏读。
	FindDeletedSinceKeyset(ctx context.Context, since, afterDeletedAt time.Time, afterID int64, limit int) ([]*models.Node, error)
	Create(ctx context.Context, n *models.Node) error
	Update(ctx context.Context, n *models.Node) error
	Delete(ctx context.Context, id int64) error
	BatchDelete(ctx context.Context, ids []int64) error
	// Restore 恢复软删除的节点(清除 deleted_at)。
	Restore(ctx context.Context, id int64) error
	// HardDelete 按 ID 物理删除节点(不可恢复,供回收站清空使用)。
	HardDelete(ctx context.Context, id int64) error
	CountByParent(ctx context.Context, parentID *int64) (int64, error)
	SumSizeByParent(ctx context.Context, parentID *int64) (int64, error)
}

// =============================================================================
// ACLRepository — 权限控制列表数据访问接口
// =============================================================================

// ACLRepository 对应 sc_acl_users / sc_acl_groups 表的 CRUD 接口。
// 用户级 ACL 与组级 ACL 合并在同一接口中。
type ACLRepository interface {
	// ---- 用户级 ACL ----
	FindUserACL(ctx context.Context, nodeID, userID int64) (*models.ACLUser, error)
	FindUserACLsByNodeIDs(ctx context.Context, nodeIDs []int64, userID int64) ([]*models.ACLUser, error)
	SetUserACL(ctx context.Context, acl *models.ACLUser) error
	DeleteUserACL(ctx context.Context, nodeID, userID int64) error
	// ListUserACLs 列出指定节点上的全部用户级 ACL(管理/展示用)。
	ListUserACLs(ctx context.Context, nodeID int64) ([]*models.ACLUser, error)

	// ---- 组级 ACL ----
	FindGroupACLs(ctx context.Context, nodeID int64, groupIDs []int64) ([]*models.ACLGroup, error)
	FindGroupACLsByNodeIDs(ctx context.Context, nodeIDs []int64, groupIDs []int64) ([]*models.ACLGroup, error)
	SetGroupACL(ctx context.Context, acl *models.ACLGroup) error
	DeleteGroupACL(ctx context.Context, nodeID, groupID int64) error
	// ListGroupACLs 列出指定节点上的全部组级 ACL(管理/展示用)。
	ListGroupACLs(ctx context.Context, nodeID int64) ([]*models.ACLGroup, error)

	// FindGrantedNodeIDs 查询某用户被显式授予 ACL 的全部节点 ID(用户级 ∪ 组级去重)。
	// 用于把"可访问范围"折算成子树前缀,支撑搜索/列举等跨节点查询。
	FindGrantedNodeIDs(ctx context.Context, userID int64, groupIDs []int64) ([]int64, error)
}

// =============================================================================
// VersionRepository — 文件版本数据访问接口
// =============================================================================

// VersionRepository 对应 sc_node_versions 表的 CRUD 接口。
type VersionRepository interface {
	FindByID(ctx context.Context, id int64) (*models.NodeVersion, error)
	// FindByNodeID 查询节点的历史版本;nodeID <= 0 表示不限节点(全量,
	// 供 VersionScanner 全局清理),> 0 时按节点过滤。
	FindByNodeID(ctx context.Context, nodeID int64, opts ListOptions) ([]*models.NodeVersion, int64, error)
	// CountBySha256Excluding 统计同 sha256 的其他版本记录数(版本清理引用计数)。
	CountBySha256Excluding(ctx context.Context, sha256 string, excludeID int64) (int64, error)
	Create(ctx context.Context, v *models.NodeVersion) error
	Delete(ctx context.Context, id int64) error
	DeleteOldVersions(ctx context.Context, nodeID int64, keep int) error
}

// VersionCleanupRepository 扩展 VersionRepository:删除旧版本记录的同时返回
// 被删版本的存储路径,供调用方清理 .versions/ 下的存储对象(需带引用计数,
// 详见 version_repo.DeleteOldVersionsReturnPaths 注释)。
type VersionCleanupRepository interface {
	VersionRepository
	// DeleteOldVersionsReturnPaths 删除旧版本并返回被删版本的 storage_path(去重)。
	DeleteOldVersionsReturnPaths(ctx context.Context, nodeID int64, keep int) ([]string, error)
}

// =============================================================================
// ShareRepository — 分享数据访问接口
// =============================================================================

// ShareRepository 对应 sc_shares / sc_share_visits 表的 CRUD 接口。
type ShareRepository interface {
	FindByID(ctx context.Context, id int64) (*models.Share, error)
	FindByToken(ctx context.Context, token string) (*models.Share, error)
	// ListShares 按条件分页查询分享(属主 / 关键词 / 状态 / 创建时间范围)。
	// OwnerID = 0 表示不限属主,仅供管理端全站查询使用;用户侧必须显式传入自己的
	// 用户 ID,否则会越权读到全站分享。
	ListShares(ctx context.Context, f ShareListFilter) ([]*models.Share, int64, error)
	Create(ctx context.Context, s *models.Share) error
	Update(ctx context.Context, s *models.Share) error
	Delete(ctx context.Context, id int64) error
	IncrementDownloads(ctx context.Context, id int64) error
	// IncrementDownloadsIfAllowed 原子条件递增下载次数:
	// 仅当 max_downloads IS NULL OR downloads < max_downloads 时递增,
	// 返回是否实际递增(RowsAffected > 0)。
	IncrementDownloadsIfAllowed(ctx context.Context, id int64) (bool, error)
	CreateVisit(ctx context.Context, v *models.ShareVisit) error
	// CountActive 统计"有效分享"数量:未过期(expire_at IS NULL 或 expire_at > now)。
	// 供 stats system collector 填充 ActiveShares 指标。
	CountActive(ctx context.Context) (int64, error)
}

// =============================================================================
// FavoriteRepository — 收藏数据访问接口
// =============================================================================

// FavoriteRepository 对应 sc_favorites 表的 CRUD 接口。
type FavoriteRepository interface {
	FindByUserID(ctx context.Context, userID int64, opts ListOptions) ([]*models.Favorite, int64, error)
	Create(ctx context.Context, f *models.Favorite) error
	Delete(ctx context.Context, userID, nodeID int64) error
	DeleteByNodeID(ctx context.Context, nodeID int64) error
}

// =============================================================================
// RecycleRepository — 回收站数据访问接口
// =============================================================================

// RecycleRepository 对应 sc_recycle 表的 CRUD 接口。
type RecycleRepository interface {
	FindByID(ctx context.Context, id int64) (*models.Recycle, error)
	FindByUserID(ctx context.Context, userID int64, opts ListOptions) ([]*models.Recycle, int64, error)
	// FindAllAdmin 全站回收站分页查询(不限属主/删除者),供管理后台使用。
	// 附带属主用户名;keyword 非空时模糊匹配 name/path。
	FindAllAdmin(ctx context.Context, keyword string, opts ListOptions) ([]*AdminRecycleRow, int64, error)
	Create(ctx context.Context, r *models.Recycle) error
	Delete(ctx context.Context, id int64) (int64, error)
	// FindExpired 查询已过期的回收站记录(expire_at < before),最多返回 limit 条
	// (limit <= 0 表示不限制,供 dry-run 等只读场景全量预览使用)。
	// 大清理必须分批:回收站积压数万条时一次性载入全部明细会放大内存压力,
	// 且调用方"取全量后逐条处理"的模式在条目处理失败时容易丢失终止条件。
	FindExpired(ctx context.Context, before time.Time, limit int) ([]*models.Recycle, error)
	// AggregateAll 聚合全部回收站记录的数量与总大小(单条 SQL,不载入明细)。
	// 供系统统计使用:此前统计走 FindExpired 只覆盖"已过期"项,
	// 口径与"回收站"语义不符(仍可还原的未过期项被漏计),known-issues K20。
	AggregateAll(ctx context.Context) (count int64, totalBytes int64, err error)
	// FindByPathPrefix 查找路径以指定前缀开头的回收记录(含前缀自身)。
	// 用于目录删除后子树恢复时查找所有子节点的回收记录。
	FindByPathPrefix(ctx context.Context, pathPrefix string) ([]*models.Recycle, error)
	// DeleteByNodeIDs 按节点 ID 列表批量删除回收记录。
	DeleteByNodeIDs(ctx context.Context, nodeIDs []int64) error
	// CountBlobReferences 统计引用指定 (storageID, storagePath) 的全部引用数
	// (Unscoped 节点[可排除 excludeNodeID] + 版本记录 + 其他回收站记录)。
	// storageID 参与匹配:同一内容寻址路径在不同存储后端上是两个不同对象,
	// 只按路径计数会让另一后端的同名路径被算作引用 → 本后端对象永不回收;
	// 传空 storageID 表示不过滤后端(storage_id 缺失的历史行始终计入,取保守侧)。
	// 供彻底删除前的引用计数判断:refs > 0 时不得物理删除 blob;
	// 计数出错时调用方必须保守跳过删除(孤儿 blob 交给 BlobGC 兜底)。
	CountBlobReferences(ctx context.Context, storageID, storagePath string, excludeNodeID int64) (refs int64, err error)
}

// =============================================================================
// SessionRepository — 会话数据访问接口
// =============================================================================

// SessionRepository 对应 sc_sessions 表的 CRUD 接口。
// refresh token 主存 Redis,此表用于审计与多端管理。
type SessionRepository interface {
	Create(ctx context.Context, s *models.Session) error
	FindByID(ctx context.Context, id string) (*models.Session, error)
	Delete(ctx context.Context, id string) error
	DeleteByUserID(ctx context.Context, userID int64) error
	FindByUserID(ctx context.Context, userID int64) ([]*models.Session, error)
}

// =============================================================================
// AppPasswordRepository — WebDAV 应用密码数据访问接口
// =============================================================================

// AppPasswordRepository 对应 sc_app_passwords 表的 CRUD 接口。
type AppPasswordRepository interface {
	FindByID(ctx context.Context, id int64) (*models.AppPassword, error)
	FindByUserID(ctx context.Context, userID int64) ([]*models.AppPassword, error)
	Create(ctx context.Context, ap *models.AppPassword) error
	Delete(ctx context.Context, id int64) error
	UpdateLastUsed(ctx context.Context, id int64, t time.Time) error
}

// =============================================================================
// ExternalIdentityRepository — OAuth 外部身份数据访问接口
// =============================================================================

// ExternalIdentityRepository 对应 sc_external_identities 表的 CRUD 接口。
// 用于 OAuth/IM 登录时按 (provider, external_id) 匹配本地用户。
type ExternalIdentityRepository interface {
	FindByID(ctx context.Context, id int64) (*models.ExternalIdentity, error)
	FindByProviderAndExternalID(ctx context.Context, provider, externalID string) (*models.ExternalIdentity, error)
	FindByUserID(ctx context.Context, userID int64) ([]*models.ExternalIdentity, error)
	// FindByProvider 查询某 provider 下绑定的全部外部身份。
	// 供组织同步(org_sync)做"本轮未出现但本地已绑定 → 禁用"的缺失用户对比。
	FindByProvider(ctx context.Context, provider string) ([]*models.ExternalIdentity, error)
	Create(ctx context.Context, ei *models.ExternalIdentity) error
	Delete(ctx context.Context, id int64) error
}

// =============================================================================
// StorageBackendRepository — 存储后端数据访问接口
// =============================================================================

// StorageBackendRepository 对应 sc_storage_backends 表的 CRUD 接口。
type StorageBackendRepository interface {
	FindByID(ctx context.Context, id string) (*models.StorageBackend, error)
	FindAll(ctx context.Context) ([]*models.StorageBackend, error)
	FindDefault(ctx context.Context) (*models.StorageBackend, error)
	Create(ctx context.Context, sb *models.StorageBackend) error
	Update(ctx context.Context, sb *models.StorageBackend) error
	Delete(ctx context.Context, id string) error
}

// =============================================================================
// SettingRepository — 系统设置数据访问接口
// =============================================================================

// SettingRepository 对应 sc_settings 表的 CRUD 接口(KV 存储)。
type SettingRepository interface {
	Get(ctx context.Context, key string) (*models.Setting, error)
	GetAll(ctx context.Context) ([]*models.Setting, error)
	Set(ctx context.Context, s *models.Setting) error
	Delete(ctx context.Context, key string) error
}

// =============================================================================
// SecurityLogRepository — 安全日志数据访问接口
// =============================================================================

// SecurityLogFilter 安全日志列表的筛选条件。零值字段表示不筛选。
//
// 从 4 个位置参数改成结构体:筛选维度增加到 5 个之后,调用点会出现
// List(ctx, 1, 50, "", "alice", "", nil, nil) 这种"一串空串"的实参列表 ——
// 传错顺序编译期不报错,只会筛出看似正常但完全错误的结果。
type SecurityLogFilter struct {
	// Action 动作,精确匹配(login/logout/register/oauth/admin/file_op/...)。空串 = 不限。
	Action string
	// Username 用户名,模糊匹配。空串 = 不限。
	Username string
	// Status 结果:success / failed。空串 = 不限。
	Status string
	// From / To 时间区间,左闭右开 [From, To)。nil = 不限该侧边界。
	From *time.Time
	To   *time.Time
}

// SecurityLogRepository 对应 sc_security_logs 表的查询接口。
type SecurityLogRepository interface {
	Create(ctx context.Context, log *models.SecurityLog) error
	List(ctx context.Context, page, pageSize int, filter SecurityLogFilter) ([]*models.SecurityLog, int64, error)
	// CountActiveUsers 统计 since 以来有成功登录记录的去重用户数。
	// 供 stats system collector 填充"活跃用户(近 7 天)"指标 —— 该字段此前
	// 在 SystemStats 中声明却从不赋值,管理后台永远显示 0。
	CountActiveUsers(ctx context.Context, since time.Time) (int64, error)
	// AggregateActiveTrend 按天分组统计 since 以来每日成功登录的去重用户数,
	// 供 stats 趋势图(type=active)使用。只返回有数据的天,缺口由上层补零。
	AggregateActiveTrend(ctx context.Context, since time.Time) ([]ActiveTrendRow, error)
}

// ActiveTrendRow 每日活跃用户数聚合结果。
type ActiveTrendRow struct {
	Day         string `gorm:"column:day"          json:"day"`
	ActiveUsers int64  `gorm:"column:active_users" json:"activeUsers"`
}
