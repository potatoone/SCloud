package scanner

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"

	"scloud/internal/models"
	"scloud/internal/pkg/logger"
	"scloud/internal/pkg/thumbkey"
	"scloud/internal/repository"
	"scloud/internal/storage"

	"go.uber.org/zap"
	"gorm.io/gorm"
)

// missingConfirmScans 同一节点连续 N 轮扫描都检测到 blob 缺失,才判定为孤儿并清理。
//
// 单次 Stat 返回 NotFound 可能是存储后端的瞬时抖动(S3/WebDAV 的 404 或网络错误),
// 直接删节点 + 回退配额会造成不可恢复的数据丢失与配额错账,故要求下一轮复扫确认。
const missingConfirmScans = 2

// missingRoundsMaxEntries 缺失计数表的条目上限:超过则整体重置(重新计数,
// 只会推迟清理、不会误删),防止存储后端长时间故障时 map 无界增长。
const missingRoundsMaxEntries = 100_000

// ConsistencyScanner 数据一致性扫描器。
// 扫描 sc_nodes 中文件类型节点(is_dir=false)的 storage_path(blob 路径)
// 在实际存储后端中是否存在；若不存在则从数据库中清理该孤立记录。
//
// Hash-based 内容寻址存储模式下，storage_path 形如 blobs/ab/abcdef...
// 同一个 blob 可被多个 Node 引用(秒传去重)，仅当所有引用节点都被删除后
// blob 才是真正的孤儿，由 blobGCScanner 负责清理。
//
// 本扫描器负责: 发现 storage_path 指向不存在的节点的 Node → 清理 Node 及关联数据。
type ConsistencyScanner struct {
	db           *gorm.DB
	nodeRepo     repository.NodeRepository
	favoriteRepo repository.FavoriteRepository
	shareRepo    repository.ShareRepository
	versionRepo  repository.VersionRepository
	userRepo     repository.UserRepository
	storageMgr   storage.Manager
	batch        int
	dryRun       bool

	// missingRounds 记录各节点"连续检测到 blob 缺失"的轮次,用于二次确认。
	// 由 mu 保护:扫描锁 TTL 为 interval+1min,单轮运行超时时可能出现并发 Run。
	missingRounds map[int64]int
	mu            sync.Mutex
}

func NewConsistencyScanner(
	db *gorm.DB,
	nodeRepo repository.NodeRepository,
	favoriteRepo repository.FavoriteRepository,
	shareRepo repository.ShareRepository,
	versionRepo repository.VersionRepository,
	userRepo repository.UserRepository,
	storageMgr storage.Manager,
	batchSize int,
	dryRun bool,
) *ConsistencyScanner {
	if batchSize <= 0 {
		batchSize = 500
	}
	return &ConsistencyScanner{
		db:            db,
		nodeRepo:      nodeRepo,
		favoriteRepo:  favoriteRepo,
		shareRepo:     shareRepo,
		versionRepo:   versionRepo,
		userRepo:      userRepo,
		storageMgr:    storageMgr,
		batch:         batchSize,
		dryRun:        dryRun,
		missingRounds: make(map[int64]int),
	}
}

// bumpMissing 增加并返回节点"连续缺失"轮次。
func (s *ConsistencyScanner) bumpMissing(nodeID int64) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.missingRounds) >= missingRoundsMaxEntries {
		// 条目过多(通常意味着存储后端长时间不可用):整体重置,重新计数
		s.missingRounds = make(map[int64]int)
	}
	s.missingRounds[nodeID]++
	return s.missingRounds[nodeID]
}

// clearMissing 清零节点的缺失计数(blob 已恢复或节点已清理)。
func (s *ConsistencyScanner) clearMissing(nodeID int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.missingRounds, nodeID)
}

// pendingMissing 返回仍在等待复扫确认的节点数(仅用于日志)。
func (s *ConsistencyScanner) pendingMissing() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.missingRounds)
}

func (s *ConsistencyScanner) Name() string { return "consistency" }

func (s *ConsistencyScanner) Run(ctx context.Context) error {
	scanned := 0
	missing := 0
	cleaned := 0
	errCount := 0

	// 游标分页(id > lastID):offset 分页在扫描过程中删除行会导致行漂移
	// (跳过或重复扫描节点),改用有序主键游标,结果稳定且无需跨页扫描。
	lastID := int64(0)
	for {
		var nodes []*models.Node
		if err := s.db.WithContext(ctx).
			Where("id > ? AND is_dir = ? AND storage_path IS NOT NULL AND storage_path != ''", lastID, false).
			Order("id ASC").
			Limit(s.batch).
			Find(&nodes).Error; err != nil {
			logger.Error("consistency scanner: query nodes failed", zap.Error(err))
			return err
		}

		if len(nodes) == 0 {
			break
		}

		for _, node := range nodes {
			scanned++
			lastID = node.ID

			// 检查存储后端中 blob 是否存在
			exists, err := s.checkStorageExists(ctx, node)
			if err != nil {
				if errors.Is(err, storage.ErrStorageNotRegistered) {
					// 存储后端未注册(如配置变更/临时摘除):该后端的节点无法验证,
					// 直接判孤儿会批量误删节点。跳过并告警,等后端恢复后再扫。
					logger.Warn("consistency scanner: storage not registered, skipping node",
						zap.Int64("node_id", node.ID),
						zap.String("storage_id", node.StorageID),
						zap.Error(err))
					continue
				}
				logger.Warn("consistency scanner: check storage failed",
					zap.Int64("node_id", node.ID),
					zap.String("path", node.Path),
					zap.Error(err))
				errCount++
				continue
			}

			if exists {
				// blob 已恢复(上次是抖动):清零该节点的缺失计数
				s.clearMissing(node.ID)
				continue
			}

			missing++
			rounds := s.bumpMissing(node.ID)
			logger.Warn("consistency scanner: orphan node detected (blob missing on disk)",
				zap.Int64("node_id", node.ID),
				zap.String("path", node.Path),
				zap.String("storage_path", ptrToStr(node.StoragePath)),
				zap.String("storage_id", node.StorageID),
				zap.Int("missing_rounds", rounds),
				zap.Int("confirm_after", missingConfirmScans))

			// 二次确认:首次发现缺失只记数,下一轮扫描仍缺失才判定为孤儿。
			// 存储后端瞬时抖动(404/网络错误)造成的"假缺失"由此被过滤掉。
			if rounds < missingConfirmScans {
				continue
			}

			if s.dryRun {
				logger.Info("dry-run: would delete orphan node",
					zap.Int64("node_id", node.ID),
					zap.String("path", node.Path))
				continue
			}

			if delErr := s.deleteOrphanNode(ctx, node); delErr != nil {
				logger.Error("consistency scanner: delete orphan node failed",
					zap.Int64("node_id", node.ID),
					zap.Error(delErr))
				errCount++
				continue
			}

			s.clearMissing(node.ID)
			cleaned++
		}

		if len(nodes) < s.batch {
			break
		}
	}

	logger.Info("consistency scan summary",
		zap.Int("scanned", scanned),
		zap.Int("missing", missing),
		zap.Int("cleaned", cleaned),
		zap.Int("awaiting_confirm", s.pendingMissing()),
		zap.Int("errors", errCount),
		zap.Bool("dry_run", s.dryRun))
	return nil
}

// checkStorageExists 检查存储后端中 blob 是否存在。
// 存储后端未注册时返回包装后的 ErrStorageNotRegistered,由调用方决定跳过。
func (s *ConsistencyScanner) checkStorageExists(ctx context.Context, node *models.Node) (bool, error) {
	if node.StoragePath == nil || *node.StoragePath == "" {
		return false, nil
	}

	st, err := s.storageMgr.Get(node.StorageID)
	if err != nil {
		if errors.Is(err, storage.ErrStorageNotRegistered) {
			return false, fmt.Errorf("%w: storage_id=%s", storage.ErrStorageNotRegistered, node.StorageID)
		}
		return false, err
	}

	_, err = st.Stat(ctx, *node.StoragePath)
	if err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			return false, nil
		}
		return false, err
	}

	return true, nil
}

// deleteOrphanNode 删除孤立节点及其关联数据。
// 依次清理: versions → favorites → shares → node → 用户配额回退。
// 注意: 不删除 blob 本身，因为同一 blob 可能被多个节点引用(秒传)。
// 孤儿 blob 的清理由 BlobGCScanner 负责。
func (s *ConsistencyScanner) deleteOrphanNode(ctx context.Context, node *models.Node) error {
	// 1. 删除所有版本记录,并清理不再被引用的版本存储对象(.versions/)。
	// 孤儿节点无回收站记录,excludeRecycleID 传 0。
	deleteVersionRecordsAndBlobs(ctx, s.db, s.versionRepo, s.storageMgr, node.StorageID, node.ID, "consistency scanner", 0)

	// 2. 删除收藏
	_ = s.favoriteRepo.DeleteByNodeID(ctx, node.ID)

	// 3. 删除关联分享
	if err := s.db.WithContext(ctx).
		Where("node_id = ?", node.ID).
		Delete(&models.Share{}).Error; err != nil {
		logger.Warn("consistency scanner: delete shares failed",
			zap.Int64("node_id", node.ID), zap.Error(err))
	}

	// 4. 删除节点自身
	if err := s.nodeRepo.Delete(ctx, node.ID); err != nil {
		return err
	}

	// 5. 回退用户配额
	if node.SizeBytes > 0 {
		_ = s.userRepo.IncrementUsedBytes(ctx, node.OwnerID, -node.SizeBytes)
	}

	return nil
}

// ============================================================================
// BlobGCScanner — 孤儿 Blob 垃圾回收扫描器
// ============================================================================

// BlobGCScanner 扫描存储后端中的 blobs/ 目录，
// 找出不被任何 sc_nodes 或 sc_node_versions 引用的孤儿 blob 并删除。
// 仅适用于 local 存储驱动。
type BlobGCScanner struct {
	db         *gorm.DB
	storageMgr storage.Manager
	batch      int
	dryRun     bool
	// quarantineRetention 病毒隔离副本的保留时长(配置口径为天,此处已是时长)。
	// <= 0 时 gcQuarantineObjects 会钳到 blobGCMtimeGrace,不会立刻删。
	quarantineRetention time.Duration
	// backends 要遍历的存储后端 ID(仅 local 驱动),来自 config.yaml。
	// 为空时本扫描器什么都扫不到 —— 见 Run 里关于不再读 sc_storage_backends 的说明。
	backends []string
}

func NewBlobGCScanner(
	db *gorm.DB,
	storageMgr storage.Manager,
	batchSize int,
	dryRun bool,
	localBackendIDs []string,
	quarantineRetentionDays ...int,
) *BlobGCScanner {
	if batchSize <= 0 {
		batchSize = 500
	}
	// 可变参数保持向后兼容:既有的不传保留期的调用点无需改动。
	days := 30
	if len(quarantineRetentionDays) > 0 && quarantineRetentionDays[0] > 0 {
		days = quarantineRetentionDays[0]
	}
	return &BlobGCScanner{
		db:                  db,
		storageMgr:          storageMgr,
		batch:               batchSize,
		dryRun:              dryRun,
		backends:            localBackendIDs,
		quarantineRetention: time.Duration(days) * 24 * time.Hour,
	}
}

func (s *BlobGCScanner) Name() string { return "blob_gc" }

// blobGCMtimeGrace 孤儿 blob 清理的修改时间宽限期。
// 修改时间在该窗口内的 blob 一律跳过,防止误删上传中/尚未入库的文件。
const blobGCMtimeGrace = 24 * time.Hour

func (s *BlobGCScanner) Run(ctx context.Context) error {
	scanned := 0
	orphan := 0
	cleaned := 0
	transcodedRemoved := 0
	versionObjectsRemoved := 0
	thumbnailsRemoved := 0
	quarantineRemoved := 0

	// 1. 从数据库收集所有被引用的 blob 路径。
	// 节点查询必须 Unscoped:软删除(回收站保留期内)的节点仍引用其 blob,
	// 被默认 scope 过滤会导致 BlobGC 误删回收站保留期内的 blob。
	referencedPaths := make(map[string]struct{})

	// 同时收集仍存在的节点 ID:转码产物按 .transcoded/<nodeID>.mp4 命名且不写 DB,
	// 判定其是否为孤儿只能依据节点 ID 是否仍存在(Unscoped,与 blob 引用口径一致)。
	liveNodeIDs := make(map[int64]struct{})

	// 以及与存活节点对应的缩略图 hash:缩略图缓存键为
	// .thumbnails/<hash>_<size>.png(hash 派生规则见 pkg/thumbkey),
	// 节点被彻底删除后其缩略图再无人读取,只能靠这里回收。
	liveThumbHashes := make(map[string]struct{})

	// 从 sc_nodes 收集(含软删除行)
	// 游标分页(id > lastID):offset 分页在删除/新增并发时会造成行漂移。
	nodeLastID := int64(0)
	for {
		var nodes []*models.Node
		if err := s.db.WithContext(ctx).Unscoped().
			Select("id, storage_path, sha256").
			Where("id > ? AND is_dir = ? AND storage_path IS NOT NULL AND storage_path != ''", nodeLastID, false).
			Order("id ASC").
			Limit(s.batch).
			Find(&nodes).Error; err != nil {
			logger.Error("blob_gc: query nodes failed", zap.Error(err))
			return err
		}
		for _, n := range nodes {
			if n.ID > nodeLastID {
				nodeLastID = n.ID
			}
			liveNodeIDs[n.ID] = struct{}{}
			if n.StoragePath != nil {
				referencedPaths[*n.StoragePath] = struct{}{}
			}
			liveThumbHashes[thumbkey.Hash(n)] = struct{}{}
		}
		if len(nodes) < s.batch {
			break
		}
	}

	// 从 sc_node_versions 收集
	verLastID := int64(0)
	for {
		var versions []*models.NodeVersion
		if err := s.db.WithContext(ctx).
			Select("id, storage_path").
			Where("id > ?", verLastID).
			Order("id ASC").
			Limit(s.batch).
			Find(&versions).Error; err != nil {
			logger.Error("blob_gc: query versions failed", zap.Error(err))
			return err
		}
		for _, v := range versions {
			if v.ID > verLastID {
				verLastID = v.ID
			}
			referencedPaths[v.StoragePath] = struct{}{}
		}
		if len(versions) < s.batch {
			break
		}
	}

	// 从 sc_recycle 收集(回收站保留期内的 blob 同样不可清理)
	recLastID := int64(0)
	for {
		var recycles []*models.Recycle
		if err := s.db.WithContext(ctx).
			Select("id, storage_path").
			Where("id > ? AND storage_path IS NOT NULL AND storage_path != ''", recLastID).
			Order("id ASC").
			Limit(s.batch).
			Find(&recycles).Error; err != nil {
			logger.Error("blob_gc: query recycle failed", zap.Error(err))
			return err
		}
		for _, r := range recycles {
			if r.ID > recLastID {
				recLastID = r.ID
			}
			if r.StoragePath != nil {
				referencedPaths[*r.StoragePath] = struct{}{}
			}
		}
		if len(recycles) < s.batch {
			break
		}
	}

	logger.Info("blob_gc: collected referenced blob paths", zap.Int("count", len(referencedPaths)))

	// 2. 遍历存储后端 blobs/ 目录，找出未引用的 blob
	//
	// 后端清单由调用方传入(config.yaml 的 storage 段,与 storage.Manager 同一来源),
	// **不再读 sc_storage_backends 表**。
	//
	// 旧实现读那张表,而它在运行时通常是空的 —— 实际后端来自 config.yaml,
	// sc_storage_backends 只有管理端 CRUD 在写,主流程并不读。后果是 BlobGC 在
	// 真实部署里 scanned=0、什么都不做:孤儿 blob、转码产物、缩略图、版本对象、
	// 病毒隔离副本全部静默不回收,而日志只显示 scanned=0,极难察觉。
	// (实测:scloud-scanner 启动日志 blob_gc scanned=0,DB 中该表 0 行。)
	//
	// 对照:stats 侧早在 Deps.Backends 的注释里踩过同一个坑,已改用 cfg.Storage。
	if len(s.backends) == 0 {
		// 显式告警而不是静默跳过:空后端清单意味着孤儿 blob/缩略图/隔离副本
		// 全部不回收,如果只在 summary 里显示 scanned=0,几乎没人会发现。
		logger.Warn("blob_gc: 没有可遍历的 local 驱动后端,本轮跳过(检查 config.yaml 的 storage 段)")
	}
	for _, sid := range s.backends {
		st, stErr := s.storageMgr.Get(sid)
		if stErr != nil {
			continue
		}

		ch, listErr := st.List(ctx, "blobs/", true)
		if listErr != nil {
			logger.Warn("blob_gc: list blobs failed", zap.String("storage_id", sid), zap.Error(listErr))
			continue
		}

		for entry := range ch {
			if entry.Err != nil {
				continue
			}
			if entry.IsDir {
				continue
			}

			// entry.Path 为相对存储根的完整路径(local 递归遍历返回的路径
			// 已包含 blobs/ 前缀,不可重复拼接)。
			scanned++
			blobPath := entry.Path

			// 跳过上传中的临时目录 blobs/tmp/(WebDAV 等驱动的分片暂存区)。
			if strings.HasPrefix(blobPath, "blobs/tmp/") {
				continue
			}

			// mtime 宽限期:仅清理修改时间超过 24h 的 blob,
			// 避免刚写入但元数据尚未入库的文件被误判为孤儿。
			if entry.ModTime.IsZero() || time.Since(entry.ModTime) < blobGCMtimeGrace {
				continue
			}

			if _, ok := referencedPaths[blobPath]; ok {
				continue // 被引用，跳过
			}

			orphan++
			logger.Warn("blob_gc: orphan blob detected",
				zap.String("storage_id", sid),
				zap.String("blob_path", blobPath),
				zap.Int64("size", entry.Size))

			if s.dryRun {
				logger.Info("dry-run: would delete orphan blob",
					zap.String("blob_path", blobPath))
				continue
			}

			if delErr := st.Delete(ctx, blobPath); delErr != nil {
				logger.Error("blob_gc: delete orphan blob failed",
					zap.String("blob_path", blobPath), zap.Error(delErr))
				continue
			}
			cleaned++
		}

		// 顺带回收转码产物:节点被硬删后 .transcoded/<nodeID>.mp4 无任何清理方
		// (BlobGC 原先只扫 blobs/),会永久占用存储。产物是可再生缓存,
		// 清理后重新预览会自动转码,故与 blob 用同一 mtime 宽限期即可。
		transcodedRemoved += gcTranscodedArtifacts(ctx, st, liveNodeIDs, s.dryRun)

		// 顺带回收缩略图缓存:节点被彻底删除后 .thumbnails/<hash>_<size>.png
		// 没有任何清理方(此前 BlobGC 的扫描范围不含该目录),随使用量持续增长。
		// 缩略图是纯缓存(重新预览即按需再生成),按"内容 hash 是否仍存在"判定。
		thumbnailsRemoved += gcThumbnails(ctx, st, liveThumbHashes, s.dryRun)

		// 回收 .versions/ 下的无引用版本对象:版本记录被 TTL/保留数清理后,
		// 其 storage_path 不再出现在引用集合(referencedPaths 已含 sc_node_versions),
		// 由此处的统一比对兜底回收(与 blobs/ 同一口径)。
		versionObjectsRemoved += gcUnreferencedObjects(ctx, st, versionPrefix, referencedPaths, s.dryRun)

		// 回收超过保留期的病毒隔离副本:隔离时节点已被软删、内容搬进
		// .quarantine/<nodeID>,此前没有任何回收方,会永久占用存储。
		quarantineRemoved += gcQuarantineObjects(ctx, st, s.quarantineRetention, s.dryRun)
	}

	logger.Info("blob_gc scan summary",
		zap.Int("scanned", scanned),
		zap.Int("orphan", orphan),
		zap.Int("cleaned", cleaned),
		zap.Int("transcoded_removed", transcodedRemoved),
		zap.Int("version_objects_removed", versionObjectsRemoved),
		zap.Int("thumbnails_removed", thumbnailsRemoved),
		zap.Int("quarantine_removed", quarantineRemoved),
		zap.Int("live_nodes", len(liveNodeIDs)),
		zap.Bool("dry_run", s.dryRun))
	return nil
}

// versionPrefix 版本文档目录前缀。
const versionPrefix = ".versions/"

// quarantinePrefix 病毒隔离区目录前缀。
// 写入方是 tasks/tasks/virus_scan_task.go:隔离副本 .quarantine/<nodeID>,
// 隔离记录 .quarantine/<nodeID>.json(quarantineRecordPath)。两者都由
// 本包回收,命名必须与写入方保持一致。
const quarantinePrefix = ".quarantine/"

// parseQuarantineObject 判定 .quarantine/ 下的一个对象是否属于隔离流程产物,
// 是则返回其 nodeID 与"是否为 .json 记录文件"。
//
// 白名单式判定:只接受纯十进制数字的 nodeID(可带 .json 后缀),其余一律拒绝。
// 这条必须严格 —— 回收动作是**删除**,而 List 返回的路径来自存储后端,
// 任何放宽都可能变成"往 .quarantine/ 里丢个文件就能让扫描器删掉别的东西"
// 或直接被路径遍历利用。具体拒绝:
//   - 非 .quarantine/ 前缀、空名、含 /(子目录与 ../ 遍历)
//   - 非纯数字名(如 .hidden、123.json.json、abc)
//   - nodeID <= 0
//
// 抽成纯函数是为了能脱离存储后端直接单测(见 consistency_scanner_test.go)。
func parseQuarantineObject(path string) (nodeID int64, isRecord bool, ok bool) {
	if !strings.HasPrefix(path, quarantinePrefix) {
		return 0, false, false
	}
	name := strings.TrimPrefix(path, quarantinePrefix)
	if name == "" || strings.Contains(name, "/") {
		return 0, false, false
	}
	base := name
	if strings.HasSuffix(name, ".json") {
		base = strings.TrimSuffix(name, ".json")
		isRecord = true
	}
	if base == "" {
		return 0, false, false
	}
	for i := 0; i < len(base); i++ {
		if base[i] < '0' || base[i] > '9' {
			return 0, false, false
		}
	}
	id, err := strconv.ParseInt(base, 10, 64)
	if err != nil || id <= 0 {
		return 0, false, false
	}
	return id, isRecord, true
}

// gcQuarantineObjects 清理超过保留期的病毒隔离副本与其记录文件,返回删除数量。
//
// 与 blobs/ 那套"按引用计数判定孤儿"的口径**不同**:隔离副本不是缓存,
// 它是安全事件的证据,所以按保留期(retention)删除,而不是看有没有人引用它
// —— 隔离时节点已被软删,按引用计数它永远算"孤儿",会在下一轮扫描被立刻删掉,
// 管理员根本来不及取证。
//
// 记录文件 .json 与副本一起到期清除:长期审计留痕不在这里,而在
// sc_security_logs(action=virus_quarantine,含 nodeID/病毒名/原路径),
// 不受本项影响。
//
// 保留期会被钳到至少 blobGCMtimeGrace(24h):配置误填 0 或极小时,
// 不能让刚隔离的样本在同一轮就被清掉。
func gcQuarantineObjects(
	ctx context.Context,
	st storage.Storage,
	retention time.Duration,
	dryRun bool,
) int {
	if retention < blobGCMtimeGrace {
		retention = blobGCMtimeGrace
	}
	ch, err := st.List(ctx, quarantinePrefix, true)
	if err != nil {
		logger.Debug("blob_gc: list quarantine failed (ignored)", zap.Error(err))
		return 0
	}

	removed := 0
	for entry := range ch {
		if entry.Err != nil || entry.IsDir {
			continue
		}
		nodeID, isRecord, ok := parseQuarantineObject(entry.Path)
		if !ok {
			continue
		}
		if entry.ModTime.IsZero() || time.Since(entry.ModTime) < retention {
			continue
		}

		if dryRun {
			logger.Info("dry-run: would purge quarantined object",
				zap.String("path", entry.Path),
				zap.Int64("node_id", nodeID),
				zap.Bool("record", isRecord))
			continue
		}
		if delErr := st.Delete(ctx, entry.Path); delErr != nil {
			logger.Error("blob_gc: purge quarantined object failed",
				zap.String("path", entry.Path), zap.Error(delErr))
			continue
		}
		removed++
		logger.Info("blob_gc: quarantined object purged after retention",
			zap.String("path", entry.Path),
			zap.Int64("node_id", nodeID),
			zap.Bool("record", isRecord),
			zap.Duration("retention", retention))
	}
	return removed
}

// gcUnreferencedObjects 清理指定前缀下不再被任何节点/版本/回收站记录引用的对象。
//
// 判定口径与 blobs/ 完全一致:对象的完整相对路径不在 referencedPaths 中即为孤儿。
// 用于回收 .versions/ 这类"记录删除后对象残留"的目录(此前不在 BlobGC 扫描范围,
// 版本记录被清理后对象永久残留)。同样保留 mtime 宽限期,避免删掉写入中的对象。
func gcUnreferencedObjects(
	ctx context.Context,
	st storage.Storage,
	prefix string,
	referencedPaths map[string]struct{},
	dryRun bool,
) int {
	ch, err := st.List(ctx, prefix, true)
	if err != nil {
		logger.Debug("blob_gc: list prefix failed (ignored)", zap.String("prefix", prefix), zap.Error(err))
		return 0
	}

	removed := 0
	for entry := range ch {
		if entry.Err != nil || entry.IsDir {
			continue
		}
		if _, ref := referencedPaths[entry.Path]; ref {
			continue
		}
		if entry.ModTime.IsZero() || time.Since(entry.ModTime) < blobGCMtimeGrace {
			continue
		}

		if dryRun {
			logger.Info("dry-run: would delete unreferenced object",
				zap.String("prefix", prefix), zap.String("path", entry.Path))
			continue
		}
		if delErr := st.Delete(ctx, entry.Path); delErr != nil {
			logger.Error("blob_gc: delete unreferenced object failed",
				zap.String("prefix", prefix), zap.String("path", entry.Path), zap.Error(delErr))
			continue
		}
		removed++
	}
	return removed
}

// transcodedPrefix 转码产物目录前缀(与 transcode.task.transcodeOutputPath 一致)。
const transcodedPrefix = ".transcoded/"

// gcTranscodedArtifacts 清理不再被任何节点引用的转码产物,返回删除数量。
//
// 判定口径:产物文件名 <nodeID>.mp4 中的节点 ID 不在 liveNodeIDs(Unscoped,
// 含回收站保留期内节点)中出现即视为孤儿。产物是可再生缓存(重新转码即可恢复),
// 但仍保留与 blob 相同的 mtime 宽限期,避免删掉正在写入的产物。
// 目录不存在/不支持列举时静默返回 0(从未转码过属正常情况)。
func gcTranscodedArtifacts(ctx context.Context, st storage.Storage, liveNodeIDs map[int64]struct{}, dryRun bool) int {
	ch, err := st.List(ctx, transcodedPrefix, true)
	if err != nil {
		logger.Debug("blob_gc: list transcoded artifacts failed (ignored)", zap.Error(err))
		return 0
	}

	removed := 0
	for entry := range ch {
		if entry.Err != nil || entry.IsDir {
			continue
		}

		name := entry.Path
		if i := strings.LastIndexByte(name, '/'); i >= 0 {
			name = name[i+1:]
		}
		idStr := strings.TrimSuffix(name, ".mp4")
		if idStr == name {
			continue // 非 <nodeID>.mp4 命名(如分片临时文件),不处理
		}
		nodeID, convErr := strconv.ParseInt(idStr, 10, 64)
		if convErr != nil {
			continue
		}
		if _, alive := liveNodeIDs[nodeID]; alive {
			continue
		}
		if entry.ModTime.IsZero() || time.Since(entry.ModTime) < blobGCMtimeGrace {
			continue
		}

		if dryRun {
			logger.Info("dry-run: would delete orphan transcoded artifact",
				zap.String("path", entry.Path))
			continue
		}
		if delErr := st.Delete(ctx, entry.Path); delErr != nil {
			logger.Error("blob_gc: delete orphan transcoded artifact failed",
				zap.String("path", entry.Path), zap.Error(delErr))
			continue
		}
		removed++
	}
	return removed
}

// gcThumbnails 清理"所属内容已不存在"的缩略图缓存,返回删除数量。
//
// 判定口径:缓存键由 pkg/thumbkey 统一构造(.thumbnails/<hash>_<size>.png,
// hash 取节点 sha256 / storage_path 哈希 / 节点 ID 哈希)。liveThumbHashes 由仍存在的
// 节点(Unscoped,含回收站保留期内节点)算出:hash 不在其中即"内容已被彻底删除",
// 该 hash 下的所有尺寸缓存都可清除。
//
// 为什么不按 size 精确判定:size 是客户端可变参数(现已在服务层钳到 [32,1024]),
// 无法枚举;按内容 hash 判定既覆盖了节点删除场景,也不会误删存活文件的其它尺寸缓存。
//
// 不符合 <hash>_<size>.png 的命名(如早期版本留下的 .thumbnails/<nodeID>.jpg)
// 读取方永远不会请求,同属死数据,一并按宽限期回收。
// 缩略图是纯缓存,但仍保留与 blob 相同的 mtime 宽限期,避免删掉正在写入的缓存。
func gcThumbnails(ctx context.Context, st storage.Storage, liveThumbHashes map[string]struct{}, dryRun bool) int {
	ch, err := st.List(ctx, thumbkey.Prefix, true)
	if err != nil {
		// 目录不存在(从未生成过缩略图)属正常情况。
		logger.Debug("blob_gc: list thumbnails failed (ignored)", zap.Error(err))
		return 0
	}

	removed := 0
	for entry := range ch {
		if entry.Err != nil || entry.IsDir {
			continue
		}
		if entry.ModTime.IsZero() || time.Since(entry.ModTime) < blobGCMtimeGrace {
			continue // 刚写入(或修改时间不可信)→ 本轮跳过
		}
		if hash, ok := thumbnailHashOf(entry.Path); ok {
			if _, alive := liveThumbHashes[hash]; alive {
				continue
			}
		}

		if dryRun {
			logger.Info("dry-run: would delete orphan thumbnail",
				zap.String("path", entry.Path))
			continue
		}
		if delErr := st.Delete(ctx, entry.Path); delErr != nil {
			logger.Error("blob_gc: delete orphan thumbnail failed",
				zap.String("path", entry.Path), zap.Error(delErr))
			continue
		}
		removed++
	}
	return removed
}

// thumbnailHashOf 从缓存文件名解析内容 hash:
// <hash>_<size>.png → (hash, true);其它命名 → ("", false),由调用方按死数据处理。
func thumbnailHashOf(path string) (string, bool) {
	name := path
	if i := strings.LastIndexByte(name, '/'); i >= 0 {
		name = name[i+1:]
	}
	name = strings.TrimSuffix(name, thumbkey.Suffix)
	if name == "" {
		return "", false
	}
	idx := strings.LastIndexByte(name, '_')
	if idx <= 0 || idx == len(name)-1 {
		return "", false
	}
	// 末段必须是十进制尺寸,避免把其它含下划线的命名误判为本格式。
	if _, convErr := strconv.Atoi(name[idx+1:]); convErr != nil {
		return "", false
	}
	return name[:idx], true
}

var (
	_ Scanner = (*ConsistencyScanner)(nil)
	_ Scanner = (*BlobGCScanner)(nil)
)

// ptrToStr 安全解引用 *string。
func ptrToStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}
