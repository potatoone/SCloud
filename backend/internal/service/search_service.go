// Package service 的搜索模块业务逻辑。
//
// search_service.go 实现:
//   - Searcher 接口: 抽象搜索引擎,支持降级切换
//   - PgSearcher: PostgreSQL tsvector 降级方案(SQLite LIKE 兼容)
//   - IndexerSearcher: 调用独立索引服务 scloud-indexer(HTTP :8090)
//   - SearchService: 主服务入口,根据配置选择搜索引擎,支持自动降级
//
// 降级策略:
//   - 正常: IndexerSearcher(索引服务可用)→ 毫秒级搜索
//   - 降级: PgSearcher(索引服务不可用)→ 秒级搜索
//   - 切换由配置 Search.Driver = pg | indexer 控制
package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"gorm.io/gorm"

	"go.uber.org/zap"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/daemonauth"
	"scloud/internal/pkg/logger"
	"scloud/internal/repository"
)

// ============================================================================
// 请求/响应结构
// ============================================================================

// SearchReq 搜索请求参数。
type SearchReq struct {
	Q        string    `json:"q"`                  // 搜索关键词
	Type     string    `json:"type"`               // file / dir,空=全部
	From     time.Time `json:"from,omitempty"`     // 更新时间范围:起始
	To       time.Time `json:"to,omitempty"`       // 更新时间范围:结束
	MinSize  int64     `json:"minSize,omitempty"`  // 最小文件大小
	MaxSize  int64     `json:"maxSize,omitempty"`  // 最大文件大小
	Ext      string    `json:"ext,omitempty"`      // 扩展名过滤(不含 .)
	OwnerID  int64     `json:"ownerId,omitempty"`  // 所有者 ID 过滤
	GroupIDs []int64   `json:"groupIds,omitempty"` // 当前用户所属组 ID(权限过滤,indexer 搜索用)
	UserIDs  []int64   `json:"userIds,omitempty"`  // 当前用户自身 ID(用户级 ACL 授权给我的文档,indexer 搜索用)
	UserID   int64     `json:"userId"`             // 当前用户 ID(权限过滤)
	IsAdmin  bool      `json:"isAdmin"`            // 当前用户是否为管理员
	Page     int       `json:"page"`               // 页码,从 1 开始
	PageSize int       `json:"pageSize"`           // 每页条数
}

// SearchItem 搜索结果项。
type SearchItem struct {
	Node      *models.Node `json:"node"`
	Highlight string       `json:"highlight,omitempty"` // 高亮片段
	Score     float64      `json:"score"`               // 相关度评分
}

// SearchResult 搜索结果。
type SearchResult struct {
	Items    []SearchItem `json:"items"`
	Total    int64        `json:"total"`
	Page     int          `json:"page"`
	PageSize int          `json:"pageSize"`
}

// ============================================================================
// Searcher 接口
// ============================================================================

// Searcher 搜索引擎抽象接口,支持降级切换。
type Searcher interface {
	// Search 执行全文检索,返回匹配的文件节点列表。
	Search(ctx context.Context, req SearchReq) (*SearchResult, error)
}

// ============================================================================
// SearchNodeRepo — PgSearcher 依赖的节点仓储接口
// ============================================================================

// SearchNodeRepo 是 PgSearcher 依赖的节点仓储接口。
// 在 repository.NodeRepository 基础上无额外扩展,保留接口以解耦。
type SearchNodeRepo interface {
	repository.NodeRepository
}

// ============================================================================
// PgSearcher — PostgreSQL tsvector 降级方案
// ============================================================================

// PgSearcher 使用 PostgreSQL tsvector 全文检索(SQLite 降级为 LIKE)。
type PgSearcher struct {
	db     *gorm.DB
	driver string // 数据库驱动名: postgres / sqlite
}

// NewPgSearcher 创建 PgSearcher 实例。
func NewPgSearcher(db *gorm.DB) *PgSearcher {
	return &PgSearcher{
		db:     db,
		driver: db.Dialector.Name(),
	}
}

// maxSharedRootPaths 单个用户在共享范围内参与搜索的最大子树根数量。
//
// 每个共享根会在 WHERE 中展开成两条 OR 条件(path = / path LIKE),条目过多会
// 让查询计划退化。达到上限时截断并告警:宁结果不全,不让搜索慢到不可用。
const maxSharedRootPaths = 200

// sharedSearchScope 描述用户在共享范围内的可搜索路径集合。
type sharedSearchScope struct {
	// Granted 是用户通过 ACL 获得读权限的子树根路径。
	Granted []string
	// Shadowed 是 Granted 子树内部"存在更近的 ACL 且未授予该用户读权限"的子树根路径。
	//
	// 为什么必须排除:权限模型是按"就近 ACL 祖先"解析的,更深层的 ACL 可以
	// **收窄**外层的授予。例如 bob 把 /home/bob 授予 carol 读权限,又把
	// /home/bob/salary 单独改为只给 bob — 此时 carol 对 /home/bob/salary/x
	// 的有效权限是 0(最近 ACL 祖先不含她),但仅按 path 前缀匹配会把
	// /home/bob/salary/x 的文件名一并返回。内容受 Check 保护打不开,
	// 文件名与路径结构却已泄露,属于不一致的访问控制。
	Shadowed []string
}

// sharedSearchScopeOf 计算该用户的可搜索共享范围。
//
// 权限模型是"就近 ACL 祖先":授予某个目录等于授予其整棵子树。因此可达范围
// 可折算为一组 path 前缀,再减去被更近 ACL 收窄的子树(见 Shadowed)。
// 此前这里只按 owner_id 过滤,导致被显式共享的文件在目录树里能看到、却永远搜不到。
//
// 仅统计至少含 PermRead 位的授予(perm & 1);perm = 0 是"显式无权限",
// 不应让文件出现在他人的搜索结果中。
//
// 范围限制:本方法只服务 PgSearcher。Meilisearch 路径(IndexerSearcher)没有等价实现,
// 原因与影响如下(启用 search.driver=indexer 前必须知悉):
//   - 索引侧的过滤条件是 `ownerId = X OR groupIds IN (...)`,而 IndexDoc.GroupIDs
//     在 nodeToIndexDoc 中从未被填充,该分支恒为空 —— 因此组过滤实际是空操作。
//   - 结论:indexer 路径**不会**越权返回他人文件(只按 ownerId 过滤,是安全的),
//     但被 ACL 共享给当前用户的文件在搜索结果中是缺失的,与目录树可见性不一致。
//   - 要补齐需要改动索引文档结构(携带可达路径前缀或 ACL 祖先),属跨服务变更,
//     超出本次范围;故在此显式记录为已知缺口而非静默行为。
//
// 该驱动器默认关闭(indexer.enabled=false),PgSearcher 是默认且完整实现。
func (s *PgSearcher) sharedSearchScopeOf(ctx context.Context, req SearchReq) *sharedSearchScope {
	if req.IsAdmin || req.UserID == 0 {
		return nil
	}
	tx := s.db.WithContext(ctx)

	var groupIDs []int64
	if err := tx.Model(&models.UserGroup{}).
		Where("user_id = ?", req.UserID).
		Pluck("group_id", &groupIDs).Error; err != nil {
		logger.Warn("search: load user groups for shared scope failed", zap.Error(err))
	}

	nodeIDs := make([]int64, 0, 8)
	seen := make(map[int64]bool)
	collect := func(ids []int64) {
		for _, id := range ids {
			if !seen[id] {
				seen[id] = true
				nodeIDs = append(nodeIDs, id)
			}
		}
	}

	var byUser []int64
	if err := tx.Model(&models.ACLUser{}).
		Where("user_id = ?", req.UserID).
		Where("(perm & 1) > 0").
		Pluck("node_id", &byUser).Error; err != nil {
		logger.Warn("search: load user acls for shared scope failed", zap.Error(err))
	}
	collect(byUser)

	if len(groupIDs) > 0 {
		var byGroup []int64
		if err := tx.Model(&models.ACLGroup{}).
			Where("group_id IN ?", groupIDs).
			Where("(perm & 1) > 0").
			Pluck("node_id", &byGroup).Error; err != nil {
			logger.Warn("search: load group acls for shared scope failed", zap.Error(err))
		}
		collect(byGroup)
	}

	if len(nodeIDs) == 0 {
		return nil
	}
	if len(nodeIDs) > maxSharedRootPaths {
		logger.Warn("search: shared root paths exceed cap, truncating",
			zap.Int64("user_id", req.UserID),
			zap.Int("roots", len(nodeIDs)),
			zap.Int("cap", maxSharedRootPaths))
		nodeIDs = nodeIDs[:maxSharedRootPaths]
	}

	// 已软删除的节点由 GORM 自动过滤(models.Node.DeletedAt),回收站内文件不参与搜索。
	var granted []string
	if err := tx.Model(&models.Node{}).
		Where("id IN ?", nodeIDs).
		Pluck("path", &granted).Error; err != nil {
		logger.Warn("search: resolve shared root paths failed", zap.Error(err))
		return nil
	}
	if len(granted) > maxSharedRootPaths {
		granted = granted[:maxSharedRootPaths]
	}
	if len(granted) == 0 {
		return nil
	}

	// 被更近 ACL 收窄的子树。
	shadowed, err := s.shadowedSubtrees(ctx, granted, req.UserID, groupIDs)
	if err != nil {
		// 无法判断收窄范围时放弃整个共享范围,退化为"只搜自己的文件"。
		// 方向上取保守侧:宁可少返回,不可把无权读取的文件名暴露出去。
		logger.Warn("search: resolve shadowed subtrees failed, dropping shared scope",
			zap.Int64("user_id", req.UserID), zap.Error(err))
		return nil
	}

	return &sharedSearchScope{Granted: granted, Shadowed: shadowed}
}

// shadowedSubtrees 找出 granted 子树内部"存在 ACL 但未授予该用户读权限"的节点路径。
//
// 这些节点是收窄点:其子树在权限计算中会解析到该节点本身(就近 ACL 祖先),
// 用户在那里有效权限为 0,因此整棵子树必须从搜索范围中排除。
//
// 单个查询完成:外层限定在 granted 前缀内,内层用两个 EXISTS 判定
// "该节点有 ACL" 且 "该节点没有授予我读权限的 ACL"(用户级 ∪ 组级)。
func (s *PgSearcher) shadowedSubtrees(
	ctx context.Context,
	granted []string,
	userID int64,
	groupIDs []int64,
) ([]string, error) {
	// 限定在 granted 前缀内(含前缀自身:前缀自身若有 ACL 且不含我,亦可收窄)。
	prefixCond := ""
	args := make([]any, 0, len(granted)*2)
	for i, p := range granted {
		if i > 0 {
			prefixCond += " OR "
		}
		prefixCond += "(path = ? OR path LIKE ? ESCAPE '\\')"
		args = append(args, p, escapeLike(p)+"/%")
	}

	q := s.db.WithContext(ctx).
		Model(&models.Node{}).
		Where("("+prefixCond+")", args...).
		// 有任意 ACL(用户级或组级)—— 无 ACL 的节点不构成收窄点,继续向上继承。
		Where("EXISTS (SELECT 1 FROM sc_acl_users au WHERE au.node_id = sc_nodes.id) "+
			"OR EXISTS (SELECT 1 FROM sc_acl_groups ag WHERE ag.node_id = sc_nodes.id)").
		// 但没有任何授予我读权限的 ACL。
		Where("NOT EXISTS (SELECT 1 FROM sc_acl_users au2 WHERE au2.node_id = sc_nodes.id "+
			"AND au2.user_id = ? AND (au2.perm & 1) > 0)", userID)

	if len(groupIDs) > 0 {
		q = q.Where("NOT EXISTS (SELECT 1 FROM sc_acl_groups ag2 WHERE ag2.node_id = sc_nodes.id "+
			"AND ag2.group_id IN ? AND (ag2.perm & 1) > 0)", groupIDs)
	}

	var shadowed []string
	if err := q.Pluck("path", &shadowed).Error; err != nil {
		return nil, fmt.Errorf("pg_searcher: shadowed subtrees: %w", err)
	}
	if len(shadowed) > maxSharedRootPaths {
		return nil, fmt.Errorf("pg_searcher: shadowed subtrees exceed cap (%d > %d)",
			len(shadowed), maxSharedRootPaths)
	}
	return shadowed, nil
}

// Search 执行全文检索。
//
// 逻辑:
//  1. 权限过滤:普通用户搜索自己的文件 + 通过 ACL 共享给自己的文件子树,管理员可搜索全部
//  2. PostgreSQL: name ILIKE '%keyword%'(走 pg_trgm 三元组 GIN 索引,见迁移 000014)
//     SQLite: name LIKE '%keyword%'
//  3. 条件过滤: type / from / to / size / ext / owner
//  4. 分页排序
func (s *PgSearcher) Search(ctx context.Context, req SearchReq) (*SearchResult, error) {
	keyword := strings.TrimSpace(req.Q)
	if keyword == "" {
		return &SearchResult{Items: []SearchItem{}, Total: 0, Page: req.Page, PageSize: req.PageSize}, nil
	}

	db := s.db.WithContext(ctx).Model(&models.Node{})

	// 权限过滤:非管理员搜索范围 = 自己的文件 ∪ 被授权共享的文件子树 − 被更近 ACL 收窄的子树
	if !req.IsAdmin {
		scope := s.sharedSearchScopeOf(ctx, req)
		if scope == nil || len(scope.Granted) == 0 {
			db = db.Where("owner_id = ?", req.UserID)
		} else {
			// owner_id 命中自己的;path 前缀命中共享子树(含共享根自身)。
			// 整段必须用括号包裹:外层还有 AND 连接的收窄条件与检索条件,
			// 不包裹的话 OR 会越过 AND 的边界,让收窄条件形同虚设。
			cond := "owner_id = ?"
			args := []any{req.UserID}
			for _, p := range scope.Granted {
				cond += " OR path = ? OR path LIKE ? ESCAPE '\\'"
				args = append(args, p, escapeLike(p)+"/%")
			}
			db = db.Where("("+cond+")", args...)

			// 排除被更近 ACL 收窄的子树。收窄点必然位于某个 granted 前缀之内,
			// 因此这里的 NOT 不会误伤用户自己的文件。
			for _, sp := range scope.Shadowed {
				db = db.Where("NOT (path = ? OR path LIKE ? ESCAPE '\\')",
					sp, escapeLike(sp)+"/%")
			}
		}
	} else if req.OwnerID > 0 {
		// 管理员可按 owner 过滤
		db = db.Where("owner_id = ?", req.OwnerID)
	}

	// 检索
	if s.driver == "postgres" {
		// PostgreSQL: pg_trgm 三元组 GIN 索引支持任意子串(含中文)的索引检索。
		// 见迁移 000014_pg_trgm_search。ESCAPE 保证用户输入的 % _ \ 被当作字面量。
		db = db.Where("name ILIKE ? ESCAPE '\\'", "%"+escapeLike(keyword)+"%")
	} else {
		// SQLite / 其他: LIKE 模糊查询(通配符转义 + ESCAPE 子句)
		db = db.Where("name LIKE ? ESCAPE '\\'", "%"+escapeLike(keyword)+"%")
	}

	// 类型过滤
	if req.Type == "file" {
		db = db.Where("is_dir = ?", false)
	} else if req.Type == "dir" {
		db = db.Where("is_dir = ?", true)
	}

	// 时间范围过滤
	if !req.From.IsZero() {
		db = db.Where("updated_at >= ?", req.From)
	}
	if !req.To.IsZero() {
		db = db.Where("updated_at <= ?", req.To)
	}

	// 大小范围过滤
	if req.MinSize > 0 {
		db = db.Where("size_bytes >= ?", req.MinSize)
	}
	if req.MaxSize > 0 {
		db = db.Where("size_bytes <= ?", req.MaxSize)
	}

	// 扩展名过滤
	if req.Ext != "" {
		ext := strings.TrimPrefix(req.Ext, ".")
		db = db.Where("ext = ?", ext)
	}

	// 计算总数
	var total int64
	if err := db.Count(&total).Error; err != nil {
		return nil, fmt.Errorf("pg_searcher: count: %w", err)
	}

	// 排序:更新时间倒序(PgSearcher 不做精确相关度排序,避免 SQL 注入风险)
	db = db.Order("updated_at DESC")

	// 分页
	page := req.Page
	if page <= 0 {
		page = 1
	}
	pageSize := req.PageSize
	if pageSize <= 0 {
		pageSize = 50
	}
	if pageSize > 500 {
		pageSize = 500
	}
	offset := (page - 1) * pageSize
	db = db.Offset(offset).Limit(pageSize)

	var nodes []*models.Node
	if err := db.Find(&nodes).Error; err != nil {
		return nil, fmt.Errorf("pg_searcher: query: %w", err)
	}

	// 构造结果
	items := make([]SearchItem, 0, len(nodes))
	for _, node := range nodes {
		items = append(items, SearchItem{
			Node:      node,
			Highlight: buildHighlight(node.Name, keyword),
			Score:     1.0, // PgSearcher 不计算精确评分
		})
	}

	return &SearchResult{
		Items:    items,
		Total:    total,
		Page:     page,
		PageSize: pageSize,
	}, nil
}

// ============================================================================
// IndexerSearcher — 调用独立索引服务 scloud-indexer
// ============================================================================

// indexerSearchReq 索引服务搜索请求(对应 indexer.md 中的 POST /search)。
type indexerSearchReq struct {
	Q          string  `json:"q"`
	Type       string  `json:"type,omitempty"`
	PathPrefix string  `json:"pathPrefix,omitempty"`
	From       string  `json:"from,omitempty"`
	To         string  `json:"to,omitempty"`
	MinSize    int64   `json:"minSize,omitempty"`
	MaxSize    int64   `json:"maxSize,omitempty"`
	Ext        string  `json:"ext,omitempty"`
	OwnerID    int64   `json:"ownerId,omitempty"`
	GroupIDs   []int64 `json:"groupIds,omitempty"`
	UserIDs    []int64 `json:"userIds,omitempty"`
	Page       int     `json:"page"`
	PageSize   int     `json:"pageSize"`
}

// indexerSearchItem 索引服务返回的单条结果。
type indexerSearchItem struct {
	ID        string  `json:"id"`
	Name      string  `json:"name"`
	Path      string  `json:"path"`
	Type      string  `json:"type"`
	Size      int64   `json:"size"`
	OwnerName string  `json:"ownerName,omitempty"`
	UpdatedAt string  `json:"updatedAt,omitempty"`
	Score     float64 `json:"score"`
}

// indexerSearchResp 索引服务搜索响应。
type indexerSearchResp struct {
	Code int `json:"code"`
	Data struct {
		Items    []indexerSearchItem `json:"items"`
		Total    int64               `json:"total"`
		Page     int                 `json:"page"`
		PageSize int                 `json:"pageSize"`
	} `json:"data"`
}

// IndexerSearcher 通过 HTTP 调用独立索引服务(scloud-indexer)执行搜索。
type IndexerSearcher struct {
	endpoint string        // 索引服务地址,如 http://localhost:8090
	token    string        // daemon 共享 token(SCLOUD_DAEMON_TOKEN);为空时不发送该头
	client   *http.Client  // HTTP 客户端(超时取 timeout)
	timeout  time.Duration // 请求超时
	db       *gorm.DB      // 用于加载搜索者的组归属(groupIds 过滤的输入);可为 nil

	// fastClient 短超时探活专用:indexer 刚失败过时用它快速判活,
	// 避免每次搜索都卡满 client 超时(5s)才降级。
	fastClient *http.Client
	// lastFail 最近一次失败的时间戳(Unix 秒,atomic),用于"刚失败过才探活"的节流。
	lastFail int64
}

// NewIndexerSearcher 创建 IndexerSearcher 实例。
//
// 参数:
//   - endpoint: **indexer 进程自身**的 API 地址(如 http://localhost:8090)。
//     注意不是 Meilisearch 地址:这里走的是本项目 {code,data} 包装的 /search 协议。
//   - timeout: 请求超时时间
//   - db: 主库连接,用于加载搜索者所属组;传 nil 时组过滤退化为空
//     (不越权,但组共享文件搜不到)。
//
// token 取环境变量 SCLOUD_DAEMON_TOKEN:daemon 侧配置了 token 时,不带
// X-Daemon-Token 的请求会被 401 拒绝,表现为"索引服务在线但搜索恒失败"。
func NewIndexerSearcher(endpoint string, timeout time.Duration, db *gorm.DB) *IndexerSearcher {
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	return &IndexerSearcher{
		endpoint:   strings.TrimRight(endpoint, "/"),
		token:      daemonauth.Token(),
		client:     &http.Client{Timeout: timeout},
		timeout:    timeout,
		db:         db,
		fastClient: &http.Client{Timeout: 800 * time.Millisecond},
	}
}

// newRequest 构造带 daemon token 的索引服务请求。
func (s *IndexerSearcher) newRequest(ctx context.Context, method, path string, body io.Reader) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, s.endpoint+path, body)
	if err != nil {
		return nil, err
	}
	if s.token != "" {
		req.Header.Set(daemonauth.TokenHeader, s.token)
	}
	return req, nil
}

// Search 调用索引服务的 POST /search 接口执行搜索。
//
// 权限传参:
//   - 非 admin:强制以当前用户 ID 作为 ownerId 过滤(防御 handler 层遗漏),
//     携带用户所属组 ID(groupIds)与用户自身 ID(userIds,对应"用户级 ACL
//     被授权给我"的文档)供索引服务做 owner OR group OR user 过滤;
//   - admin:仅按可选的 ownerId 过滤,不携带主体过滤。
func (s *IndexerSearcher) Search(ctx context.Context, req SearchReq) (result *SearchResult, retErr error) {
	// 任何失败都记录时间戳,供"刚失败过才探活"的节流逻辑使用(见下方 fast-check)。
	defer func() {
		if retErr != nil {
			atomic.StoreInt64(&s.lastFail, time.Now().Unix())
		}
	}()

	// 权限过滤参数:非 admin 强制 OwnerID = 当前用户
	ownerID := req.OwnerID
	groupIDs := req.GroupIDs
	userIDs := req.UserIDs
	if !req.IsAdmin {
		ownerID = req.UserID
		// handler 层从不传 GroupIDs,组归属在此按需加载(PgSearcher 的
		// sharedSearchScopeOf 语义相同,但那条链路自己在 SQL 里过滤,
		// 索引链路必须把主体集合交给远端)。
		// 加载失败仅降级:组共享文件搜不到,绝不放大可见范围。
		if len(groupIDs) == 0 && req.UserID > 0 && s.db != nil {
			if err := s.db.WithContext(ctx).
				Model(&models.UserGroup{}).
				Where("user_id = ?", req.UserID).
				Pluck("group_id", &groupIDs).Error; err != nil {
				logger.Warn("indexer_searcher: load user groups failed, group filter disabled",
					zap.Int64("user_id", req.UserID), zap.Error(err))
				groupIDs = nil
			}
		}
		if userIDs == nil && req.UserID > 0 {
			userIDs = []int64{req.UserID}
		}
	}

	// 构造索引服务请求
	indexReq := indexerSearchReq{
		Q:        req.Q,
		Type:     req.Type,
		MinSize:  req.MinSize,
		MaxSize:  req.MaxSize,
		Ext:      strings.TrimPrefix(req.Ext, "."),
		OwnerID:  ownerID,
		GroupIDs: groupIDs,
		UserIDs:  userIDs,
		Page:     req.Page,
		PageSize: req.PageSize,
	}
	if !req.From.IsZero() {
		indexReq.From = req.From.Format(time.RFC3339)
	}
	if !req.To.IsZero() {
		indexReq.To = req.To.Format(time.RFC3339)
	}

	body, err := json.Marshal(indexReq)
	if err != nil {
		return nil, fmt.Errorf("indexer_searcher: marshal request: %w", err)
	}

	// 构造 HTTP 请求(带 daemon token)
	httpReq, err := s.newRequest(ctx, http.MethodPost, "/search", bytes.NewReader(body))
	if err != nil {
		return nil, fmt.Errorf("indexer_searcher: new request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")

	// indexer 刚失败过(30s 内):先用短超时探活,失败立即返回交由上层熔断/降级,
	// 避免每次搜索都卡满整段请求超时(修复"indexer 启用未跑阻塞搜索")。
	// 健康稳态下不额外打探活请求,不影响正常搜索延迟。
	if time.Now().Unix()-atomic.LoadInt64(&s.lastFail) < 30 {
		if !s.reachable(ctx) {
			return nil, fmt.Errorf("indexer_searcher: indexer not reachable")
		}
	}

	// 发送请求
	resp, err := s.client.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("indexer_searcher: request failed: %w", err)
	}
	defer resp.Body.Close()

	respBody, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("indexer_searcher: read response: %w", err)
	}

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("indexer_searcher: server returned %d: %s", resp.StatusCode, string(respBody))
	}

	// 解析响应
	var indexResp indexerSearchResp
	if err := json.Unmarshal(respBody, &indexResp); err != nil {
		return nil, fmt.Errorf("indexer_searcher: unmarshal response: %w", err)
	}

	if indexResp.Code != 0 {
		return nil, fmt.Errorf("indexer_searcher: server error code %d", indexResp.Code)
	}

	// 转换为统一结果格式
	items := make([]SearchItem, 0, len(indexResp.Data.Items))
	for _, item := range indexResp.Data.Items {
		node := &models.Node{
			Name:      item.Name,
			Path:      item.Path,
			SizeBytes: item.Size,
		}
		// P1-8: 回填节点 ID,否则前端拿到 ID="0" 无法打开/预览/鉴权/分享。
		if id, err := strconv.ParseInt(item.ID, 10, 64); err == nil {
			node.ID = id
		}
		if item.Type == "dir" {
			node.IsDir = true
		}
		if item.UpdatedAt != "" {
			if t, err := time.Parse(time.RFC3339, item.UpdatedAt); err == nil {
				node.UpdatedAt = t
			}
		}
		items = append(items, SearchItem{
			Node:      node,
			Highlight: item.Name,
			Score:     item.Score,
		})
	}

	page := indexResp.Data.Page
	if page <= 0 {
		page = req.Page
	}
	pageSize := indexResp.Data.PageSize
	if pageSize <= 0 {
		pageSize = req.PageSize
	}

	return &SearchResult{
		Items:    items,
		Total:    indexResp.Data.Total,
		Page:     page,
		PageSize: pageSize,
	}, nil
}

// Ping 检查索引服务是否可用(同样携带 daemon token)。
func (s *IndexerSearcher) Ping(ctx context.Context) error {
	httpReq, err := s.newRequest(ctx, http.MethodGet, "/health", nil)
	if err != nil {
		return err
	}
	resp, err := s.client.Do(httpReq)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("indexer_searcher: health check returned %d", resp.StatusCode)
	}
	return nil
}

// reachable 用短超时专用客户端探活索引服务 /health。
// 仅在 indexer 刚失败过的窗口内调用(见 Search 的 fast-check),
// 用于快速判定 indexer 是否已启动/网络是否可达,从而立即降级到 PgSearcher,
// 而不必等待整段请求超时。探活本身失败即视为不可达。
func (s *IndexerSearcher) reachable(ctx context.Context) bool {
	req, err := s.newRequest(ctx, http.MethodGet, "/health", nil)
	if err != nil {
		return false
	}
	resp, err := s.fastClient.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	return resp.StatusCode == http.StatusOK
}

// ============================================================================
// SearchService — 搜索服务主入口
// ============================================================================

// 熔断器参数:连续失败次数达到阈值后熔断,期间直接走降级搜索引擎;
// 熔断到期后放行请求探测(半开),成功则恢复,失败则重新熔断。
const (
	// 阈值降到 2:indexer 未启动/网络抖动时更快切到 PgSearcher,
	// 避免首轮多次搜索都卡满请求超时(修复"indexer 启用未跑阻塞搜索")。
	breakerFailThreshold = 2                // 连续失败熔断阈值
	breakerOpenDuration  = 60 * time.Second // 熔断持续时间
)

// SearchService 搜索服务,根据配置选择搜索引擎,支持自动降级。
// 内置熔断器:IndexerSearcher 连续超时/错误达到阈值后熔断 60s,
// 期间请求直接走 PgSearcher,避免每次搜索都等待 indexer 超时拖慢响应。
type SearchService struct {
	primary  Searcher // 主搜索引擎
	fallback Searcher // 降级搜索引擎(PgSearcher)
	driver   string   // 当前使用的驱动: pg | indexer

	// 熔断器状态(atomic)
	breakerFailCount int64 // 连续失败计数(成功时归零)
	breakerOpenUntil int64 // 熔断截止时间(UnixNano);0 表示熔断器闭合
}

// NewSearchService 创建搜索服务实例。
//
// 参数:
//   - driver: 搜索驱动 pg | indexer
//   - db: GORM 数据库连接(PgSearcher 使用)
//   - indexerEndpoint: 索引服务地址(IndexerSearcher 使用,空则不启用)
//   - indexerTimeout: 索引服务请求超时
func NewSearchService(driver string, db *gorm.DB, indexerEndpoint string, indexerTimeout time.Duration) *SearchService {
	pgSearcher := NewPgSearcher(db)

	svc := &SearchService{
		fallback: pgSearcher,
		driver:   driver,
	}

	// 根据配置选择主搜索引擎
	if driver == "indexer" && indexerEndpoint != "" {
		svc.primary = NewIndexerSearcher(indexerEndpoint, indexerTimeout, db)
	} else {
		svc.primary = pgSearcher
		svc.driver = "pg"
	}

	return svc
}

// Search 执行搜索。主搜索引擎失败时自动降级到 PgSearcher。
// 熔断策略:primary(非 PgSearcher)连续失败 >= breakerFailThreshold 次后熔断,
// 熔断期内直接走 fallback;熔断到期后放行单个请求探测(半开),成功恢复、失败续熔。
func (s *SearchService) Search(ctx context.Context, req SearchReq) (*SearchResult, error) {
	// 规范化分页参数
	if req.Page <= 0 {
		req.Page = 1
	}
	if req.PageSize <= 0 {
		req.PageSize = 50
	}

	// PgSearcher 作为 primary 时无需熔断(降级对象是自身)
	breakable := s.primary != s.fallback

	// 熔断期(半开判断):now >= breakerOpenUntil 视为到期,放行探测
	if breakable {
		now := time.Now().UnixNano()
		if openUntil := atomic.LoadInt64(&s.breakerOpenUntil); openUntil > 0 && now < openUntil {
			logger.Debug("search: breaker open, using PgSearcher directly",
				zap.String("driver", s.driver))
			result, err := s.fallback.Search(ctx, req)
			if err != nil {
				return nil, response.NewApiError(response.ErrCodeDatabaseError, "搜索服务不可用")
			}
			return result, nil
		}
	}

	// 尝试主搜索引擎
	result, err := s.primary.Search(ctx, req)
	if err != nil {
		if breakable {
			s.recordPrimaryFailure()
		}
		// 主搜索引擎失败,尝试降级
		if breakable {
			logger.Warn("search: primary searcher failed, falling back to PgSearcher",
				zap.String("driver", s.driver),
				zap.Error(err))
			result, err = s.fallback.Search(ctx, req)
			if err != nil {
				return nil, response.NewApiError(response.ErrCodeDatabaseError, "搜索服务不可用")
			}
			return result, nil
		}
		// 已经是 PgSearcher,直接返回错误
		return nil, response.NewApiError(response.ErrCodeDatabaseError, "搜索失败: "+err.Error())
	}

	if breakable {
		s.recordPrimarySuccess()
	}

	return result, nil
}

// recordPrimaryFailure 记录主搜索引擎一次失败,达到阈值时打开熔断器。
func (s *SearchService) recordPrimaryFailure() {
	count := atomic.AddInt64(&s.breakerFailCount, 1)
	if count >= breakerFailThreshold {
		atomic.StoreInt64(&s.breakerOpenUntil, time.Now().Add(breakerOpenDuration).UnixNano())
		atomic.StoreInt64(&s.breakerFailCount, 0)
		logger.Warn("search: breaker opened, falling back to PgSearcher for a while",
			zap.String("driver", s.driver),
			zap.Duration("duration", breakerOpenDuration))
	}
}

// recordPrimarySuccess 主搜索引擎成功:重置失败计数与熔断状态(半开探测成功恢复)。
func (s *SearchService) recordPrimarySuccess() {
	if atomic.SwapInt64(&s.breakerFailCount, 0) > 0 || atomic.LoadInt64(&s.breakerOpenUntil) > 0 {
		atomic.StoreInt64(&s.breakerOpenUntil, 0)
		logger.Info("search: breaker closed, primary searcher recovered",
			zap.String("driver", s.driver))
	}
}

// ============================================================================
// 辅助函数
// ============================================================================

// escapeLike 转义 LIKE 模式中的通配符与转义符,配合 `ESCAPE '\'` 使用。
func escapeLike(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `%`, `\%`)
	s = strings.ReplaceAll(s, `_`, `\_`)
	return s
}

// buildHighlight 构造高亮片段(简单的关键词标记)。
// 将匹配的关键词用 <em> 标签包裹,大小写不敏感。
func buildHighlight(name, keyword string) string {
	words := strings.Fields(keyword)
	result := name
	for _, w := range words {
		if w == "" {
			continue
		}
		lower := strings.ToLower(result)
		lw := strings.ToLower(w)
		searchFrom := 0
		for {
			idx := strings.Index(lower[searchFrom:], lw)
			if idx < 0 {
				break
			}
			absIdx := searchFrom + idx
			end := absIdx + len(lw)
			result = result[:absIdx] + "<em>" + result[absIdx:end] + "</em>" + result[end:]
			// 更新 lower 和搜索起点(跳过已替换部分 + <em></em> 标签)
			lower = strings.ToLower(result)
			searchFrom = end + 9 // 9 = len("<em></em>")
			if searchFrom > len(lower) {
				break
			}
		}
	}
	return result
}

// 确保 errors 包被引用。
var _ = errors.Is
