// Package indexer 实现独立索引服务,负责全文索引与搜索。
//
// 使用独立数据库(Meilisearch),定时从主库拉取增量建索引。
// 自带 HTTP Server 提供搜索 API。
package indexer

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"scloud/internal/cache"
	"scloud/internal/models"
	"scloud/internal/pkg/indexsignal"
	"scloud/internal/pkg/logger"
	"scloud/internal/repository"

	"go.uber.org/zap"
	"gorm.io/gorm"
)

// IndexEngine 索引引擎接口。
type IndexEngine interface {
	Name() string
	BatchUpsert(ctx context.Context, docs []IndexDoc) error
	Delete(ctx context.Context, id string) error
	// BatchDelete 批量删除文档(删除目录子树时一次请求移除多条,避免逐条 HTTP 往返)。
	BatchDelete(ctx context.Context, ids []string) error
	ClearAll(ctx context.Context) error
	Search(ctx context.Context, req SearchReq) (*SearchResult, error)
}

// IndexDoc 索引文档。
type IndexDoc struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Path       string `json:"path"`
	ParentPath string `json:"parentPath"`
	Type       string `json:"type"`
	Mime       string `json:"mime"`
	Ext        string `json:"ext"`
	Size       int64  `json:"size"`
	OwnerID    int64  `json:"ownerId"`
	OwnerName  string `json:"ownerName"`
	StorageID  string `json:"storageId"`
	CreatedAt  string `json:"createdAt"`
	UpdatedAt  string `json:"updatedAt"`
	IsDeleted  bool   `json:"isDeleted"`
	// GroupIDs / UserIDs:除属主外对该文档可见的主体(搜索过滤
	// `ownerId = me OR groupIds IN (...) OR userIds IN (...)` 的文档侧输入)。
	// 由 buildDocs 按"就近 ACL"语义计算,须与 EffectivePerm 口径一致;
	// ACL 变更不写节点行,时效性由 indexsignal 脏子树队列保证。
	GroupIDs []int64 `json:"groupIds"`
	UserIDs  []int64 `json:"userIds"`
}

// SearchReq 搜索请求。
type SearchReq struct {
	Query      string  `json:"q"`
	Type       string  `json:"type"`
	PathPrefix string  `json:"pathPrefix"`
	OwnerID    int64   `json:"ownerId"`
	GroupIDs   []int64 `json:"groupIds"`
	UserIDs    []int64 `json:"userIds"`
	MinSize    int64   `json:"minSize"`
	MaxSize    int64   `json:"maxSize"`
	Ext        string  `json:"ext"`
	From       string  `json:"from"` // RFC3339,更新时间下界
	To         string  `json:"to"`   // RFC3339,更新时间上界
	Page       int     `json:"page"`
	PageSize   int     `json:"pageSize"`
}

// SearchResult 搜索结果。
type SearchResult struct {
	Items    []SearchItem `json:"items"`
	Total    int64        `json:"total"`
	Page     int          `json:"page"`
	PageSize int          `json:"pageSize"`
}

// SearchItem 搜索结果项。
type SearchItem struct {
	ID        string  `json:"id"`
	Name      string  `json:"name"`
	Path      string  `json:"path"`
	Type      string  `json:"type"`
	Size      int64   `json:"size"`
	OwnerName string  `json:"ownerName"`
	UpdatedAt string  `json:"updatedAt"`
	Score     float64 `json:"score"`
}

// IndexerManager 索引管理器。
//
// nodeRepo 用扩展接口(NodeRepositoryExt):脏子树重同步需要
// ListSubtreeByPath(按路径前缀整树拉取),它不在窄接口上。
type IndexerManager struct {
	engine    IndexEngine
	nodeRepo  repository.NodeRepositoryExt
	redis     *cache.Redis
	db        *gorm.DB
	batchSize int
	mu        sync.RWMutex
	interval  time.Duration
	// syncMu 串行化"写索引"的整轮操作(DeltaSync 与 FullReindex 互斥)。
	// mu 只保护 interval 配置字段,不能兼作同步互斥:重建的 ClearAll 若与增量的
	// upsert/delete 交错执行,增量会把 ClearAll 之前的旧页数据写回已清空的索引,
	// 且两者共用同一游标 key(后写者覆盖前写者)导致漏同步窗口。
	syncMu sync.Mutex
}

// NewIndexerManager 创建索引管理器。
func NewIndexerManager(engine IndexEngine, nodeRepo repository.NodeRepositoryExt, redis *cache.Redis, batchSize int) *IndexerManager {
	if batchSize <= 0 {
		batchSize = 500
	}
	return &IndexerManager{
		engine:    engine,
		nodeRepo:  nodeRepo,
		redis:     redis,
		batchSize: batchSize,
		interval:  5 * time.Minute,
	}
}

// SetDB 注入 *gorm.DB,用于从 sc_settings KV 表热更配置。
func (m *IndexerManager) SetDB(db *gorm.DB) {
	m.db = db
}

// SetInterval 动态更新同步间隔(供热更使用)。
func (m *IndexerManager) SetInterval(d time.Duration) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.interval = d
}

// GetInterval 返回当前同步间隔。
func (m *IndexerManager) GetInterval() time.Duration {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.interval
}

// deltaSyncCursorKey Redis 中增量同步游标的 key(indexer 内部私有常量)。
//
// 说明:该 key 仅由 indexer 包自身读写,故保留为包内常量;命名遵循
// cache/keys.go 的规范前缀 scloud:<category>:<identifier>,后续若被其他模块
// 共享,应统一收口到 cache/keys.go。
const deltaSyncCursorKey = "scloud:indexer:cursor"

// DeltaSync 增量同步:从主库拉取"自游标以来发生变化"的节点,新增/更新写入引擎,
// 已软删除(删除进回收站、病毒隔离)的从引擎移除。
//
// 为什么必须处理删除:软删除只写 deleted_at 而不改 updated_at,若仅按
// updated_at 拉取(旧实现),被删除的文件会永远留在索引里 —— 用户删掉的文件
// 仍能按文件名/路径搜出来,且 `IsDeleted` 标记从未被写入过。
//
// 两条流分开推进(存活流按 updated_at、删除流按 deleted_at),各自用键集游标翻页:
//   - 两种变化的时间列不同,合成一条 `updated_at > ? OR deleted_at > ?` 再按
//     updated_at 排序时,新删除的行会按其旧的 updated_at 排到已读位置而永久漏读;
//   - 键集游标(而非 OFFSET)保证同步期间的并发修改不会让任何行被跳过,详见
//     repository.FindUpdatedSinceKeyset 的说明。
//
// 游标语义:
//   - since 在本轮同步开始时固定,翻页只前进键集游标,查询窗口不漂移;
//   - 本轮结束后游标写为**本轮开始时间**(而非最后一条记录的时间):
//     同步期间发生的并发变更,其时间戳必然大于本轮开始时间,由下一轮兜底;
//     以下轮开始时间为游标最坏只重复处理少量记录(upsert/delete 均幂等),不丢数据;
//   - 时间戳用 RFC3339Nano:秒级精度会让"与开始时间同秒但更早"的变更在下一轮
//     被 `>` 判断漏掉。
func (m *IndexerManager) DeltaSync(ctx context.Context) error {
	// 与 FullReindex 互斥:见 syncMu 字段说明。手动触发的重建会让本轮增量等待,
	// 这是正确性优先的取舍(增量轮次通常远短于重建)。
	m.syncMu.Lock()
	defer m.syncMu.Unlock()

	runStart := time.Now()

	cursor, err := m.redis.Get(ctx, deltaSyncCursorKey)
	if err != nil || cursor == "" {
		cursor = runStart.Add(-24 * time.Hour).Format(time.RFC3339Nano)
	}

	since, err := time.Parse(time.RFC3339, cursor)
	if err != nil {
		since = runStart.Add(-24 * time.Hour)
	}

	logger.Info("delta sync started", zap.String("cursor", cursor))

	// 先重同步脏子树(ACL 变更 / 重命名等不体现在 updated_at 上的变更),
	// 失败不阻断常规增量:信号丢失只会延迟生效,重同步幂等。
	m.resyncDirtySubtrees(ctx)

	upserted, err := m.syncLiveNodes(ctx, since)
	if err != nil {
		return err
	}
	removed, err := m.syncRemovedNodes(ctx, since)
	if err != nil {
		return err
	}

	// 游标只在整轮成功后推进(中途 return 会保留旧游标,下一轮重放)。
	if err := m.redis.Set(ctx, deltaSyncCursorKey, runStart.Format(time.RFC3339Nano), 0); err != nil {
		logger.Warn("delta sync: persist cursor failed", zap.Error(err))
	}

	logger.Info("delta sync completed",
		zap.Int("upserted", upserted),
		zap.Int("removed", removed))
	return nil
}

// syncLiveNodes 拉取 since 之后新增/更新的存活节点并按批 upsert,返回写入文档数。
// 键集游标只前进不回退:已读到的行被再次修改只会重复 upsert(幂等),不会漏行。
func (m *IndexerManager) syncLiveNodes(ctx context.Context, since time.Time) (int, error) {
	upserted := 0
	var afterUpdated time.Time
	var afterID int64
	for {
		nodes, err := m.nodeRepo.FindUpdatedSinceKeyset(ctx, since, afterUpdated, afterID, m.batchSize)
		if err != nil {
			return upserted, fmt.Errorf("delta sync fetch live batch after %d: %w", afterID, err)
		}
		if len(nodes) == 0 {
			return upserted, nil
		}

		docs, err := m.buildDocs(ctx, nodes)
		if err != nil {
			return upserted, fmt.Errorf("delta sync build docs after %d: %w", afterID, err)
		}
		if err := m.engine.BatchUpsert(ctx, docs); err != nil {
			return upserted, fmt.Errorf("delta sync batch upsert after %d: %w", afterID, err)
		}
		upserted += len(docs)

		last := nodes[len(nodes)-1]
		afterUpdated, afterID = last.UpdatedAt, last.ID
		if len(nodes) < m.batchSize {
			return upserted, nil
		}
	}
}

// syncRemovedNodes 拉取 since 之后被软删除的节点并按批从索引移除,返回移除文档数。
// 独立按 deleted_at 排序推进(见 DeltaSync 注释),与存活流互不干扰。
func (m *IndexerManager) syncRemovedNodes(ctx context.Context, since time.Time) (int, error) {
	removed := 0
	var afterDeleted time.Time
	var afterID int64
	for {
		nodes, err := m.nodeRepo.FindDeletedSinceKeyset(ctx, since, afterDeleted, afterID, m.batchSize)
		if err != nil {
			return removed, fmt.Errorf("delta sync fetch deleted batch after %d: %w", afterID, err)
		}
		if len(nodes) == 0 {
			return removed, nil
		}

		ids := make([]string, 0, len(nodes))
		for _, n := range nodes {
			ids = append(ids, fmt.Sprintf("%d", n.ID))
		}
		if err := m.engine.BatchDelete(ctx, ids); err != nil {
			return removed, fmt.Errorf("delta sync batch delete after %d: %w", afterID, err)
		}
		removed += len(ids)

		last := nodes[len(nodes)-1]
		// deleted_at 在 SQL 层已保证非空,取指针值作为下一批的游标。
		afterDeleted = last.DeletedAt.Time
		afterID = last.ID
		if len(nodes) < m.batchSize {
			return removed, nil
		}
	}
}

// FullReindex 全量重建:清空索引 + 全量写入(仅存活节点,软删节点自然不在索引)。
//
// 游标同样写为**本轮开始时间**(见 DeltaSync 的游标说明):重建期间发生的删除
// 记录 deleted_at 会大于该时间,下一轮增量同步据此把文档移除;若写成
// "最后一条记录的 updated_at",重建中途的删除会被永久跳过。重建本身也是
// 清理历史僵尸文档的兜底手段(例如清库前已被硬删除、无从追溯的记录)。
func (m *IndexerManager) FullReindex(ctx context.Context) error {
	// 与 DeltaSync 互斥:ClearAll 与增量写交错会互相覆盖(见 syncMu 字段说明)。
	m.syncMu.Lock()
	defer m.syncMu.Unlock()

	runStart := time.Now()
	logger.Info("full reindex started")

	if err := m.engine.ClearAll(ctx); err != nil {
		return fmt.Errorf("clear all: %w", err)
	}

	totalDocs := 0
	var afterUpdated time.Time
	var afterID int64
	for {
		// 从时间零点开始拉取所有存活节点(默认 scope 已排除软删节点)。
		// 键集游标(而非 OFFSET):重建期间被修改的行会移出已读位置,
		// OFFSET 分页会把它漏掉且其 updated_at 早于新游标 —— 除非再次人工重建,
		// 该文档将一直缺失。键集分页下它只会被重复读到(upsert 幂等)。
		nodes, err := m.nodeRepo.FindUpdatedSinceKeyset(ctx, time.Time{}, afterUpdated, afterID, m.batchSize)
		if err != nil {
			return fmt.Errorf("full reindex fetch batch after %d: %w", afterID, err)
		}
		if len(nodes) == 0 {
			break
		}

		docs, err := m.buildDocs(ctx, nodes)
		if err != nil {
			return fmt.Errorf("full reindex build docs after %d: %w", afterID, err)
		}
		if err := m.engine.BatchUpsert(ctx, docs); err != nil {
			return fmt.Errorf("full reindex batch upsert after %d: %w", afterID, err)
		}
		totalDocs += len(docs)

		last := nodes[len(nodes)-1]
		afterUpdated, afterID = last.UpdatedAt, last.ID
		if len(nodes) < m.batchSize {
			break
		}
	}

	// 游标推进到本轮开始时间(RFC3339Nano),与本轮最后一条记录的 updated_at 无关。
	if err := m.redis.Set(ctx, deltaSyncCursorKey, runStart.Format(time.RFC3339Nano), 0); err != nil {
		logger.Warn("full reindex: persist cursor failed", zap.Error(err))
	}

	logger.Info("full reindex completed", zap.Int("docs", totalDocs))
	return nil
}

// StartSyncLoop 启动增量同步循环。
func (m *IndexerManager) StartSyncLoop(ctx context.Context, interval string, fullOnStart bool) {
	if d, err := time.ParseDuration(interval); err == nil {
		m.SetInterval(d)
	}

	if fullOnStart {
		if err := m.FullReindex(ctx); err != nil {
			logger.Error("full reindex failed", zap.Error(err))
		}
	}

	timer := time.NewTimer(10 * time.Second)
	defer timer.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			if err := m.DeltaSync(ctx); err != nil {
				logger.Error("delta sync failed", zap.Error(err))
			}
			m.mu.RLock()
			iv := m.interval
			m.mu.RUnlock()
			timer.Reset(iv)
		}
	}
}

// nodeToIndexDoc 将 models.Node 转换为 IndexDoc。
func nodeToIndexDoc(n *models.Node) IndexDoc {
	doc := IndexDoc{
		ID:        fmt.Sprintf("%d", n.ID),
		Name:      n.Name,
		Path:      n.Path,
		Type:      "file",
		Size:      n.SizeBytes,
		OwnerID:   n.OwnerID,
		StorageID: n.StorageID,
		CreatedAt: n.CreatedAt.Format(time.RFC3339),
		UpdatedAt: n.UpdatedAt.Format(time.RFC3339),
	}
	if n.IsDir {
		doc.Type = "dir"
	}
	if n.Mime != nil {
		doc.Mime = *n.Mime
	}
	if n.Ext != nil {
		doc.Ext = *n.Ext
	}
	// 计算 parentPath
	if idx := strings.LastIndex(n.Path, "/"); idx > 0 {
		doc.ParentPath = n.Path[:idx]
	} else {
		doc.ParentPath = "/"
	}
	return doc
}

// ============================================================================
// 文档构建:OwnerName / GroupIDs / UserIDs 补全
// ============================================================================

// aclAnchor 一条"ACL 锚点":挂在某个活节点上的用户级/组级授权,
// 连同该节点的路径与属主(索引文档 groupIds/userIds 的计算输入)。
type aclAnchor struct {
	Path    string
	OwnerID int64
	Subject int64
	Perm    int16
	IsGroup bool
}

// buildDocs 把一批节点转为索引文档,补齐 OwnerName 与按"就近 ACL"语义
// 计算的 GroupIDs/UserIDs。DeltaSync / FullReindex / 脏子树重同步共用,
// 保证三条链路产出的文档字段完全一致。
func (m *IndexerManager) buildDocs(ctx context.Context, nodes []*models.Node) ([]IndexDoc, error) {
	if len(nodes) == 0 {
		return nil, nil
	}

	owners := distinctOwnerIDs(nodes)
	anchors, err := m.loadACLAnchors(ctx, owners)
	if err != nil {
		return nil, err
	}
	ownerNames, err := m.loadOwnerNames(ctx, owners)
	if err != nil {
		return nil, err
	}

	docs := make([]IndexDoc, 0, len(nodes))
	for _, n := range nodes {
		doc := nodeToIndexDoc(n)
		doc.OwnerName = ownerNames[n.OwnerID]
		doc.GroupIDs, doc.UserIDs = visibleSubjects(n.Path, n.OwnerID, anchors)
		docs = append(docs, doc)
	}
	return docs, nil
}

// loadACLAnchors 拉取指定属主集合的全部 ACL 锚点(用户级 + 组级)。
//
// ACL 行数量通常远小于节点数量(每次共享一条),按属主过滤后单次载入、
// 内存中逐文档匹配,避免逐节点 N+1。JOIN 活节点(显式 deleted_at 条件,
// 手写 JOIN 不在 GORM 默认 scope 内)取路径与属主;用户级 ACL 排除
// subject == 属主 的行 —— 属主对自身文件的可见性由 ownerId 过滤保证
// (EffectivePerm 对 owner 直接全量放行),写进文档只会徒增体积。
func (m *IndexerManager) loadACLAnchors(ctx context.Context, ownerIDs []int64) ([]aclAnchor, error) {
	if len(ownerIDs) == 0 {
		return nil, nil
	}
	anchors := make([]aclAnchor, 0, 16)

	var userRows []struct {
		UserID  int64
		Perm    int16
		Path    string
		OwnerID int64
	}
	if err := m.db.WithContext(ctx).
		Table("sc_acl_users au").
		Select("au.user_id, au.perm, n.path, n.owner_id").
		Joins("JOIN sc_nodes n ON n.id = au.node_id AND n.deleted_at IS NULL").
		Where("n.owner_id IN ? AND au.user_id <> n.owner_id", ownerIDs).
		Scan(&userRows).Error; err != nil {
		return nil, fmt.Errorf("indexer: load user acl anchors: %w", err)
	}
	for _, r := range userRows {
		anchors = append(anchors, aclAnchor{
			Path: r.Path, OwnerID: r.OwnerID, Subject: r.UserID, Perm: r.Perm,
		})
	}

	var groupRows []struct {
		GroupID int64
		Perm    int16
		Path    string
		OwnerID int64
	}
	if err := m.db.WithContext(ctx).
		Table("sc_acl_groups ag").
		Select("ag.group_id, ag.perm, n.path, n.owner_id").
		Joins("JOIN sc_nodes n ON n.id = ag.node_id AND n.deleted_at IS NULL").
		Where("n.owner_id IN ?", ownerIDs).
		Scan(&groupRows).Error; err != nil {
		return nil, fmt.Errorf("indexer: load group acl anchors: %w", err)
	}
	for _, r := range groupRows {
		anchors = append(anchors, aclAnchor{
			Path: r.Path, OwnerID: r.OwnerID, Subject: r.GroupID, Perm: r.Perm, IsGroup: true,
		})
	}
	return anchors, nil
}

// loadOwnerNames 批量取属主显示名(nickname 优先,回退 username)。
// 搜索结果项的 OwnerName 此前从未被填充,前端展示恒为空。
func (m *IndexerManager) loadOwnerNames(ctx context.Context, ownerIDs []int64) (map[int64]string, error) {
	names := make(map[int64]string, len(ownerIDs))
	if len(ownerIDs) == 0 {
		return names, nil
	}
	var rows []models.User
	if err := m.db.WithContext(ctx).
		Model(&models.User{}).
		Select("id, username, nickname").
		Where("id IN ?", ownerIDs).
		Find(&rows).Error; err != nil {
		return nil, fmt.Errorf("indexer: load owner names: %w", err)
	}
	for _, u := range rows {
		name := u.Username
		if u.Nickname != nil && *u.Nickname != "" {
			name = *u.Nickname
		}
		names[u.ID] = name
	}
	return names, nil
}

// visibleSubjects 计算单节点文档的 groupIds/userIds。
//
// 可见性语义必须与 EffectivePerm 完全一致:对某节点,生效的 ACL 是**沿父链
// 向上最近的"存在任意 ACL 的节点"**,权限 = 该节点上各主体授权的并集;
// 更近的 ACL 节点整体取代祖先授权 —— 哪怕它没有提到某主体,该主体也无权。
// 因此这里取"匹配该路径的最长锚点路径"作为唯一生效锚点,只计入其上带
// PermRead 位的主体;若按主体分别取最近锚点(组走组链、用户走用户链),
// 祖先上授予组的用户会在被更近的、未提及它的 ACL 收窄后仍然可见 —— 过度授权。
//
// PermRead = 1(与 service.PermRead 一致,按位与判断;perm=0 是显式收窄)。
func visibleSubjects(nodePath string, ownerID int64, anchors []aclAnchor) (groupIDs []int64, userIDs []int64) {
	bestLen := -1
	effective := make([]aclAnchor, 0, 4)
	for _, a := range anchors {
		if a.OwnerID != ownerID {
			continue
		}
		if a.Path != nodePath && !strings.HasPrefix(nodePath, a.Path+"/") {
			continue
		}
		switch {
		case bestLen == -1 || len(a.Path) > bestLen:
			bestLen = len(a.Path)
			effective = effective[:0]
			effective = append(effective, a)
		case len(a.Path) == bestLen:
			effective = append(effective, a)
		}
	}
	if bestLen == -1 {
		return nil, nil
	}
	for _, a := range effective {
		if a.Perm&1 == 0 {
			continue
		}
		if a.IsGroup {
			groupIDs = append(groupIDs, a.Subject)
		} else {
			userIDs = append(userIDs, a.Subject)
		}
	}
	sort.Slice(groupIDs, func(i, j int) bool { return groupIDs[i] < groupIDs[j] })
	sort.Slice(userIDs, func(i, j int) bool { return userIDs[i] < userIDs[j] })
	return groupIDs, userIDs
}

// distinctOwnerIDs 去重提取节点集合的属主 ID。
func distinctOwnerIDs(nodes []*models.Node) []int64 {
	seen := make(map[int64]bool, len(nodes))
	out := make([]int64, 0, 4)
	for _, n := range nodes {
		if !seen[n.OwnerID] {
			seen[n.OwnerID] = true
			out = append(out, n.OwnerID)
		}
	}
	return out
}

// ============================================================================
// 脏子树重同步(消费 indexsignal 队列)
// ============================================================================

// resyncDirtySubtrees 消费主进程广播的脏子树队列,按路径重拉节点重建文档。
//
// 典型来源:
//   - ACL 授权/撤权:不写任何节点行,文档的 groupIds/userIds 已失真;
//   - 目录重命名/移动:子树 path 经裸 SQL 批量改写(UpdatePathPrefix),
//     不触发 updated_at,常规增量同步永远看不到这批变更。
//
// 路径对应的根节点已不存在时跳过:文档删除由常规增量的 deleted_at 链路负责。
// 本函数不返回错误 —— 信号是尽力而为的时效性优化,单子树失败记日志后
// 继续处理其余子树,不能让整轮增量同步失败。
func (m *IndexerManager) resyncDirtySubtrees(ctx context.Context) {
	paths := indexsignal.DrainSubtrees(ctx, m.redis)
	if len(paths) == 0 {
		return
	}
	logger.Info("delta sync: resync dirty subtrees", zap.Int("paths", len(paths)))
	for _, root := range paths {
		if err := m.resyncSubtree(ctx, root); err != nil {
			logger.Warn("delta sync: resync subtree failed",
				zap.String("root", root), zap.Error(err))
		}
	}
}

// resyncSubtree 重拉一个子树(含根自身)并重建文档,按 batchSize 分批写入,
// 避免巨型子树(如对整个 /home 授权)一次载入全部文档。
func (m *IndexerManager) resyncSubtree(ctx context.Context, rootPath string) error {
	root, err := m.nodeRepo.FindByPath(ctx, rootPath)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil
		}
		return fmt.Errorf("find root %s: %w", rootPath, err)
	}
	nodes := []*models.Node{root}
	subtree, err := m.nodeRepo.ListSubtreeByPath(ctx, rootPath)
	if err != nil {
		return fmt.Errorf("list subtree %s: %w", rootPath, err)
	}
	nodes = append(nodes, subtree...)

	for i := 0; i < len(nodes); i += m.batchSize {
		end := i + m.batchSize
		if end > len(nodes) {
			end = len(nodes)
		}
		docs, err := m.buildDocs(ctx, nodes[i:end])
		if err != nil {
			return err
		}
		if len(docs) > 0 {
			if err := m.engine.BatchUpsert(ctx, docs); err != nil {
				return fmt.Errorf("resync batch upsert: %w", err)
			}
		}
	}
	logger.Info("delta sync: subtree resynced",
		zap.String("root", rootPath), zap.Int("nodes", len(nodes)))
	return nil
}
