// Package service 实现上传与下载业务逻辑。
//
// upload_service.go 实现分片上传 / 秒传 / 断点续传 / 合并,对应文档
// docs/features/upload.md(语义)与 docs/api/README.md(契约)。
//
// 跨模块依赖只通过接口(PermissionChecker / TaskDispatcher)注入,
// 不直接依赖 BE-CORE 的 permission_service / tasks 实现。
package service

import (
	"context"
	"errors"
	"fmt"
	"io"
	stdmime "mime"
	"sort"
	"strconv"
	"strings"
	"time"

	"scloud/internal/cache"
	"scloud/internal/config"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/crypto"
	"scloud/internal/pkg/id"
	"scloud/internal/pkg/logger"
	pkglmime "scloud/internal/pkg/mime"
	pkgpath "scloud/internal/pkg/path"
	"scloud/internal/repository"
	"scloud/internal/storage"
)

// ============================================================================
// 跨模块端口接口(由其他模块实现,通过构造函数注入)
// ============================================================================

// PermissionChecker 校验用户对某虚拟路径的位掩码权限。
// 实现由 BE-CORE 的 permission_service 提供,此处仅依赖接口。
type PermissionChecker interface {
	// Check 校验 userID 对 nodePath 是否具备 perm 位权限,不具备时返回错误。
	Check(ctx context.Context, userID int64, nodePath string, perm int) error
	// CheckNodes 批量校验 userID 对一组节点是否都具备 perm 位权限,
	// 任一节点不满足即返回错误(语义与逐节点 Check 一致)。
	//
	// 存在的意义是消除 N+1:zip 打包的前置校验会遍历整棵子树(上限一万条目),
	// 逐节点 Check 是"每节点两次节点查询";批量实现(EffectivePermForNodes)
	// 把父链查找与用户/组 ACL 查询收成按最近 ACL 节点分组的分批查询。
	// nodes 必须是调用方已读取的节点(本方法不做存在性校验)。
	CheckNodes(ctx context.Context, userID int64, nodes []*models.Node, perm int) error
}

// TaskDispatcher 异步投递缩略图 / 转码 / 病毒扫描任务。
// 实现由 tasks 模块基于 asynq 提供,此处仅依赖接口,避免直接依赖 asynq。
type TaskDispatcher interface {
	// EnqueueThumbnail 投递缩略图生成任务。
	EnqueueThumbnail(ctx context.Context, nodeID int64, storageID, storagePath, mime string) error
	// EnqueueTranscode 投递媒体转码任务。
	EnqueueTranscode(ctx context.Context, nodeID int64, storageID, storagePath, mime string) error
	// EnqueueVirusScan 投递病毒扫描任务。
	EnqueueVirusScan(ctx context.Context, nodeID int64, storageID, storagePath string) error
}

// OwnerPerms 文件所有者具备的全部权限掩码,用于构造节点 DTO。
const OwnerPerms = PermRead | PermWrite | PermDelete | PermShare | PermUpload | PermDownload

// defaultUploadTTL 上传会话在 Redis 中的默认过期时间。
const defaultUploadTTL = 24 * time.Hour

// SettingIntReader 读取整型系统设置(上传大小上限等热更新参数)。
// 仅依赖 settingsService 的 GetInt,避免上传服务直接耦合 settings 模块。
type SettingIntReader interface {
	GetInt(key string, def int64) int64
}

// ============================================================================
// UploadService — 分片上传 / 秒传 / 断点续传 / 合并
// ============================================================================

// UploadService 实现上传模块的全部业务逻辑。
type UploadService struct {
	nodeRepo   repository.NodeRepository
	userRepo   repository.UserRepository
	storageMgr storage.Manager
	cache      *cache.Redis
	perm       PermissionChecker
	tasks      TaskDispatcher
	cfg        config.UploadConfig
	previewCfg config.PreviewConfig
	settings   SettingIntReader // 可选:文件与协作上限(MAX_UPLOAD_SIZE 等)
	storageID  string           // 默认存储后端 ID
	ttl        time.Duration
}

// NewUploadService 创建上传服务实例。
// defaultStorageID 为默认存储后端 ID(来自 config.Storage.DefaultID)。
func NewUploadService(
	nodeRepo repository.NodeRepository,
	userRepo repository.UserRepository,
	storageMgr storage.Manager,
	cache *cache.Redis,
	perm PermissionChecker,
	tasks TaskDispatcher,
	cfg config.UploadConfig,
	previewCfg config.PreviewConfig,
	settings SettingIntReader,
	defaultStorageID string,
) *UploadService {
	return &UploadService{
		nodeRepo:   nodeRepo,
		userRepo:   userRepo,
		storageMgr: storageMgr,
		cache:      cache,
		perm:       perm,
		tasks:      tasks,
		cfg:        cfg,
		previewCfg: previewCfg,
		settings:   settings,
		storageID:  defaultStorageID,
		ttl:        defaultUploadTTL,
	}
}

// SetTTL 设置上传会话过期时间,供上层覆盖默认值。
func (s *UploadService) SetTTL(ttl time.Duration) {
	if ttl > 0 {
		s.ttl = ttl
	}
}

// chunkSize 返回生效的分片大小。
func (s *UploadService) chunkSize() int64 {
	if s.cfg.ChunkSize > 0 {
		return s.cfg.ChunkSize
	}
	return 5 * 1024 * 1024
}

// maxUploadSize 返回生效的上传文件大小上限(字节)。
// 后台「文件与协作」的 MAX_UPLOAD_SIZE 优先;未配置时回落启动配置(config.upload.max_file_size)。
func (s *UploadService) maxUploadSize() int64 {
	if s.settings != nil {
		return s.settings.GetInt("MAX_UPLOAD_SIZE", s.cfg.MaxFileSize)
	}
	return s.cfg.MaxFileSize
}

// ============================================================================
// 入参 / 出参 DTO(与 http 层解耦)
// ============================================================================

// UploadInitParams 上传初始化参数。
type UploadInitParams struct {
	Path   string // 目标目录路径
	Name   string // 文件名
	Size   int64  // 文件大小(字节)
	Sha256 string // 内容 SHA-256(秒传检查用,可为空)
	Mtime  int64  // 客户端文件修改时间(Unix 秒)
}

// UploadChunkParams 分片上传参数。
type UploadChunkParams struct {
	UserID   int64
	UploadID string
	Index    int       // 分片序号,从 0 开始
	Total    int       // 分片总数
	Chunk    io.Reader // 分片内容
	Size     int64     // 分片大小(字节)
}

// UploadCompleteParams 合并分片参数。
type UploadCompleteParams struct {
	UploadID string
	Path     string
	Name     string
	Sha256   string
}

// UploadInitResult 上传初始化结果。
// Instant=true 时 Node 有效;否则 UploadID/Uploaded/ChunkSize 有效。
type UploadInitResult struct {
	Instant   bool
	Node      *models.Node
	UploadID  string
	Uploaded  []int
	ChunkSize int64
}

// UploadChunkResult 分片上传结果。
type UploadChunkResult struct {
	Index    int
	Uploaded int
}

// ============================================================================
// Init — 初始化上传 / 秒传检查 / 断点续传
// ============================================================================

// canInstantReuse 判断秒传命中能否被请求者复用。
//
// 命中自己的节点直接允许;命中他人节点时要求请求者对该文件**同时**具备 Read
// 与 Download 权限,否则跳过秒传、回退普通分片上传(客户端真实上传字节)。
//
// 为什么不能只看 Read:Read(1)与 Download(32)是两个独立位,Read 只表示
// "能看见/能列/能取元信息",Download 才表示"能把内容取走"。秒传会在请求者
// 名下新建一个指向同一 blob 的节点,而该节点的 OwnerPerms 是全权限 —— 仅被
// 授予只读的用户可借此把"只读"升级为"可下载、可分享",属于权限提升。
func (s *UploadService) canInstantReuse(ctx context.Context, userID int64, hit *models.Node) bool {
	if hit.OwnerID == userID {
		return true
	}
	if s.perm.Check(ctx, userID, hit.Path, PermRead|PermDownload) == nil {
		return true
	}
	logger.S().Infow("upload: instant reuse denied by permission",
		"user_id", userID, "owner_id", hit.OwnerID, "node_id", hit.ID)
	return false
}

// Init 初始化一次上传会话,或在内容命中时秒传,或在残留会话存在时返回续传进度。
func (s *UploadService) Init(ctx context.Context, userID int64, p UploadInitParams) (*UploadInitResult, error) {
	// 1. 权限校验:目标目录需具备 Upload 位。
	if err := s.perm.Check(ctx, userID, p.Path, PermUpload); err != nil {
		return nil, err
	}

	// 2. 读取用户(获取配额上限;实际预扣由 TryIncreaseUsedBytes 原子完成,
	// 消除"读-判-写"配额校验的 TOCTOU 竞态)。
	user, err := s.userRepo.FindByID(ctx, userID)
	if err != nil {
		return nil, response.NewApiError(response.ErrCodeDatabaseError, "查询用户失败")
	}

	// 3. 文件大小上限(0 表示不限)。优先读「文件与协作」后台设置,回落 config。
	limit := s.maxUploadSize()
	if limit > 0 && p.Size > limit {
		return nil, response.ErrFileTooLarge
	}

	// 4. 路径规范化与同名冲突检测。
	dirPath := pkgpath.Normalize(p.Path)
	name := sanitizeName(p.Name)
	if name == "" {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "文件名非法")
	}
	fullPath := pkgpath.Join(dirPath, name)
	if existing, err := s.nodeRepo.FindByPath(ctx, fullPath); err == nil && existing != nil {
		return nil, response.ErrAlreadyExists
	}

	storageID := s.storageID
	chunk := s.chunkSize()

	// 5. 秒传检查:按 (sha256, storageID) 查找已有节点。
	// Hash-based 内容寻址: 同一内容只存一份 blob, 多个 Node 共享同一 storage_path。
	//
	// 跨用户命中必须校验读权限:sha256 是可公开计算的(镜像/发行版/被索引资产),
	// 若无条件复用,知道 sha256 即可零字节"上传"并下载他人无权访问的内容。
	if p.Sha256 != "" {
		if hit, err := s.nodeRepo.FindBySha256(ctx, p.Sha256, storageID); err == nil && hit != nil && hit.StoragePath != nil &&
			s.canInstantReuse(ctx, userID, hit) {
			// 以存储对象的实际大小入账与建节点,不信任客户端声明的 p.Size:
			// 声明 size=0 可零配额秒传任意已知 sha 的既有内容,声明超大值则
			// 虚增 used_bytes/节点大小(影响统计与下载 Content-Length)。
			// Stat 失败(驱动异常)时回退声明值,保持旧行为可用。
			actualSize := p.Size
			if st, stErr := s.storageMgr.Get(storageID); stErr == nil {
				if info, statErr := st.Stat(ctx, *hit.StoragePath); statErr == nil && info != nil && info.Size >= 0 {
					actualSize = info.Size
				}
			}
			// 原子预扣配额(条件 UPDATE,判断 RowsAffected)
			ok, qErr := s.userRepo.TryIncreaseUsedBytes(ctx, userID, actualSize, user.QuotaBytes)
			if qErr != nil {
				return nil, response.NewApiError(response.ErrCodeDatabaseError, "更新配额失败")
			}
			if !ok {
				return nil, response.ErrQuotaExceeded
			}
			// 秒传: 直接复用已有 blob, 无需复制磁盘文件
			node, err := s.createFileNode(ctx, userID, dirPath, name, fullPath, actualSize, p.Sha256, *hit.StoragePath, storageID)
			if err != nil {
				_ = s.userRepo.IncrementUsedBytes(ctx, userID, -actualSize) // 释放预扣的配额
				return nil, err
			}
			// 秒传也要走完整后置处理：否则带毒/需缩略图/需转码的内容会长期缺扫描与派生文件。
			s.enqueuePostUploadTasks(ctx, node, *hit.StoragePath)
			return &UploadInitResult{Instant: true, Node: node}, nil
		}
	}

	// 6. 断点续传:按 (userID, sha256) 查找残留会话。
	if p.Sha256 != "" {
		if upID, err := s.cache.Get(ctx, resumeKey(userID, p.Sha256)); err == nil && upID != "" {
			if sess, err := s.loadSession(ctx, upID); err == nil && sess != nil &&
				sess.UserID == userID && sess.Size == p.Size && sess.Name == name && sess.Path == dirPath {
				uploaded, _ := s.partsList(ctx, upID)
				return &UploadInitResult{
					UploadID:  upID,
					Uploaded:  uploaded,
					ChunkSize: sess.ChunkSize,
				}, nil
			}
		}
	}

	// 7. 创建新的上传会话。
	uploadID, err := s.newUploadID()
	if err != nil {
		return nil, response.NewApiError(response.ErrCodeDatabaseError, "生成上传 ID 失败")
	}
	// 原子预扣配额(条件 UPDATE,判断 RowsAffected)。
	ok, qErr := s.userRepo.TryIncreaseUsedBytes(ctx, userID, p.Size, user.QuotaBytes)
	if qErr != nil {
		return nil, response.NewApiError(response.ErrCodeDatabaseError, "更新配额失败")
	}
	if !ok {
		return nil, response.ErrQuotaExceeded
	}

	total := totalParts(p.Size, chunk)
	// 会话期一律使用私有临时路径, 内容寻址 blob 路径在 Complete 校验通过后才生成
	// (见 Complete 的移动逻辑, 与 upload_service/dedup_scanner 的 blobPath 保持一致)。
	//
	// 安全约束:客户端声明的 sha256 不可信 —— 分片内容可能与声明不符(恶意构造,
	// 或"先哈希后修改文件"的非恶意场景)。若会话直接指向 blobPath(claimed_sha):
	//   1. Complete 合并结果会先写入该共享路径, 覆盖已被其他节点引用的 blob;
	//   2. 校验失败/放弃上传时的 Delete/Abort 会误删共享 blob,
	//   两者都会导致引用该 blob 的所有文件 404。
	// sha256 仅用于秒传检查与断点续传索引, 不决定存储路径。
	storagePath := cache.UploadPendingPath(uploadID)
	sess := &cache.UploadSession{
		UploadID:    uploadID,
		UserID:      userID,
		Path:        dirPath,
		Name:        name,
		FullPath:    fullPath,
		Size:        p.Size,
		Sha256:      p.Sha256,
		StorageID:   storageID,
		StoragePath: storagePath,
		TotalParts:  total,
		ChunkSize:   chunk,
		Mtime:       p.Mtime,
		CreatedAt:   time.Now().Unix(),
	}
	if err := s.saveSession(ctx, sess); err != nil {
		_ = s.userRepo.IncrementUsedBytes(ctx, userID, -p.Size) // 释放预扣的配额
		return nil, response.NewApiError(response.ErrCodeDatabaseError, "保存上传会话失败")
	}
	if p.Sha256 != "" {
		_ = s.cache.Set(ctx, resumeKey(userID, p.Sha256), uploadID, s.ttl)
	}
	return &UploadInitResult{
		UploadID:  uploadID,
		Uploaded:  []int{},
		ChunkSize: chunk,
	}, nil
}

// ============================================================================
// Chunk — 分片上传
// ============================================================================

// Chunk 接收并持久化一个分片,更新 Redis 分片位图,不写节点元数据。
func (s *UploadService) Chunk(ctx context.Context, p UploadChunkParams) (*UploadChunkResult, error) {
	sess, err := s.loadSession(ctx, p.UploadID)
	if err != nil {
		return nil, err
	}
	if sess.UserID != p.UserID {
		return nil, response.ErrNoPermission
	}
	if p.Total != sess.TotalParts {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "分片总数与会话不一致")
	}
	if p.Index < 0 || p.Index >= sess.TotalParts {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "分片序号越界")
	}
	// 分片大小上限:非末片不得超过 chunkSize;末片可小于。
	if p.Size > sess.ChunkSize {
		return nil, response.ErrFileTooLarge
	}

	st, err := s.storageMgr.Get(sess.StorageID)
	if err != nil {
		return nil, response.NewApiError(response.ErrCodeStorageWriteFail, "存储后端不可用")
	}
	if err := st.PutPart(ctx, p.UploadID, sess.StoragePath, p.Index, p.Chunk, p.Size); err != nil {
		logger.S().Warnw("put part failed", "uploadId", p.UploadID, "index", p.Index, "err", err)
		return nil, response.ErrStorageWriteFail
	}

	// 更新 Redis 分片位图(使用 SET,避免读-改-写竞态)。
	// 并为位图设置与会话一致的 TTL,避免放弃上传后永久残留。
	if err := s.cache.Client().SAdd(ctx, partsKey(p.UploadID), strconv.Itoa(p.Index)).Err(); err != nil {
		return nil, response.NewApiError(response.ErrCodeDatabaseError, "记录分片位图失败")
	}
	// 分片到达时两类 key 都要续期,不能只续位图:
	// 位图活着而会话本体已过期时,大文件/慢速网络下超过 TTL(24h)的上传会在
	// Complete 阶段报"会话不存在或已过期",已传字节全部作废;更糟的是孤儿会话
	// 扫描器的 cutoff 同为 24h,存在"会话先过期、扫描器再也扫不到"的窗口,
	// Init 阶段原子预扣的配额将永不返还。
	_ = s.cache.Client().Expire(ctx, partsKey(p.UploadID), s.ttl)
	_ = s.cache.Client().Expire(ctx, cache.UploadKey(p.UploadID), s.ttl)
	count, _ := s.partsCount(ctx, p.UploadID)
	return &UploadChunkResult{Index: p.Index, Uploaded: count}, nil
}

// ============================================================================
// Complete — 合并分片
// ============================================================================

// Complete 校验分片齐全、合并、校验 hash、写节点元数据、触发缩略图任务。
//
// 两阶段幂等:合并成功后先把会话标记为 finalizing(finalizingKey 记录
// "sha|storagePath")并保留 Redis 会话;若随后建节点/配额操作失败,
// 客户端可重试 Complete,直接进入建节点阶段继续完成,而不会因会话被删
// 得到 ErrUploadNotFound 导致文件成无引用孤儿。建节点成功后才清会话。
func (s *UploadService) Complete(ctx context.Context, userID int64, p UploadCompleteParams) (*models.Node, error) {
	sess, err := s.loadSession(ctx, p.UploadID)
	if err != nil {
		return nil, err
	}
	if sess.UserID != userID {
		return nil, response.ErrNoPermission
	}
	// 再次校验目标目录上传权限(会话可能跨越权限变更)。
	if err := s.perm.Check(ctx, userID, sess.Path, PermUpload); err != nil {
		return nil, err
	}

	// 阶段二重试:合并已完成(finalizing 标记存在),直接用保存的 sha/路径建节点。
	// 配额已在 Init 时原子预扣且未释放,无需再次操作。
	if fin, err := s.cache.Get(ctx, finalizingKey(p.UploadID)); err == nil && fin != "" {
		return s.finalizeNode(ctx, userID, p.UploadID, sess, fin)
	}

	// 1. 校验全部分片齐全。
	uploaded, err := s.partsList(ctx, p.UploadID)
	if err != nil {
		return nil, response.NewApiError(response.ErrCodeDatabaseError, "查询分片位图失败")
	}
	if !allPartsPresent(uploaded, sess.TotalParts) {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "分片不完整,请补传缺失分片")
	}

	st, err := s.storageMgr.Get(sess.StorageID)
	if err != nil {
		return nil, response.NewApiError(response.ErrCodeStorageWriteFail, "存储后端不可用")
	}

	// 2. 存储后端合并分片。
	if err := st.CompleteMultipart(ctx, p.UploadID, sess.StoragePath); err != nil {
		logger.S().Warnw("complete multipart failed", "uploadId", p.UploadID, "err", err)
		return nil, response.ErrStorageWriteFail
	}

	// 2.5 校验合并后对象的真实大小与会话声明值一致。
	//
	// 客户端可以在 Init 时谎报 size:TotalParts 是按声明值算出来的,而 Chunk
	// 只校验"单片不超过 chunkSize",因此声明 1 字节同样能用单片塞进最多
	// chunkSize(默认 5MB)字节。后果是落盘 N MB、配额只扣声明值
	// (TryIncreaseUsedBytes 在 Init 按 p.Size 预扣),且 node.SizeBytes 与真实
	// 内容不符(下载 Content-Length 与实际字节数不一致)。合并后必须实测对象
	// 大小并拒绝不一致,同时清理临时对象、回退预扣配额。
	// Stat 失败(驱动不支持)时保持旧行为放行,宁可放过也不阻断正常上传。
	if info, statErr := st.Stat(ctx, sess.StoragePath); statErr == nil && info != nil {
		if info.Size != sess.Size {
			_ = st.Delete(ctx, sess.StoragePath)
			_ = st.AbortMultipart(ctx, p.UploadID, sess.StoragePath)
			_ = s.userRepo.IncrementUsedBytes(ctx, userID, -sess.Size)
			s.cleanupRedis(ctx, p.UploadID, sess.Sha256, userID)
			logger.S().Warnw("upload complete: declared size mismatch, rejected",
				"uploadId", p.UploadID, "user_id", userID,
				"declared", sess.Size, "actual", info.Size)
			return nil, response.NewApiError(response.ErrCodeParamInvalid,
				fmt.Sprintf("上传文件实际大小(%d 字节)与声明大小(%d 字节)不一致", info.Size, sess.Size))
		}
	}

	// 3. 计算最终 sha256 并与请求比对。
	//
	// 采用"Complete 时流式读取"方案:storage.Get 返回流式 ReadCloser,
	// crypto.SHA256Reader 内部为 io.Copy 到 sha256 hasher,全程不把文件驻留内存,
	// 消除了原先 ReadFile 全量加载造成的内存峰值。
	//
	// 未在 PutPart 落盘时增量哈希:分片可乱序/并发到达,SHA256 无法由各分片
	// 哈希拼接得出最终值;要真正省掉这次重读需在存储驱动的 CompleteMultipart
	// 合并流上挂钩,但 s3 走原生 Multipart、local/其他驱动各有实现,挂钩成本高
	// 且需改动不在本任务范围内的驱动。故保留一次流式重读(IO 仍在,内存峰值已消)。
	rc, _, err := st.Get(ctx, sess.StoragePath)
	if err != nil {
		return nil, response.NewApiError(response.ErrCodeStorageWriteFail, "读取合并对象失败")
	}
	gotSha, err := crypto.SHA256Reader(rc)
	_ = rc.Close()
	if err != nil {
		return nil, response.NewApiError(response.ErrCodeStorageWriteFail, "计算哈希失败")
	}
	if gotSha != p.Sha256 {
		// hash 不匹配:清理临时对象与 Redis 记录,并释放 Init 时预扣的配额。
		_ = st.Delete(ctx, sess.StoragePath)
		_ = st.AbortMultipart(ctx, p.UploadID, sess.StoragePath)
		_ = s.userRepo.IncrementUsedBytes(ctx, userID, -sess.Size)
		s.cleanupRedis(ctx, p.UploadID, sess.Sha256, userID)
		return nil, response.ErrHashMismatch
	}

	// 4. Hash-based: 将合并后的文件移动到 blob 路径(内容寻址)。
	// 路径不含扩展名,与 Init / 去重扫描保持同一映射。
	storagePath := blobPath(gotSha)
	if sess.StoragePath != storagePath {
		// Init 时可能用了临时路径或旧 hash, 现在移动到正确的 blob 路径
		if _, statErr := st.Stat(ctx, storagePath); statErr == nil {
			// blob 已存在(另一个节点已上传同内容), 删除刚合并的临时文件
			_ = st.Delete(ctx, sess.StoragePath)
		} else {
			// blob 不存在, 将合并文件移到 blob 路径
			if moveErr := st.Move(ctx, sess.StoragePath, storagePath); moveErr != nil {
				logger.S().Warnw("move to blob path failed, keeping original", "from", sess.StoragePath, "to", storagePath, "err", moveErr)
				storagePath = sess.StoragePath // 回退: 保持原路径
			}
		}
	}

	// 5. 标记 finalizing(记录 sha 与最终 blob 路径)后创建节点。
	// 配额已在 Init 时原子预扣,此处无需再增加;建节点失败时保留会话允许重试。
	finValue := gotSha + "|" + storagePath
	if err := s.cache.Set(ctx, finalizingKey(p.UploadID), finValue, s.ttl); err != nil {
		return nil, response.NewApiError(response.ErrCodeDatabaseError, "标记上传会话状态失败")
	}
	node, err := s.createFileNode(ctx, userID, sess.Path, sess.Name, sess.FullPath, sess.Size, gotSha, storagePath, sess.StorageID)
	if err != nil {
		// 同名冲突(409):重试 Complete 结果不变,清会话并释放预扣配额,
		// 让用户改名后重新上传;否则会话悬挂至 TTL,期间配额被白白占用。
		var apiErr *response.ApiError
		if errors.As(err, &apiErr) && apiErr.Code == response.ErrCodeAlreadyExists {
			_ = s.userRepo.IncrementUsedBytes(ctx, userID, -sess.Size)
			s.cleanupRedis(ctx, p.UploadID, sess.Sha256, userID)
			return nil, err
		}
		// 其他失败(存储/DB 抖动)保留会话允许重试(finalizing 已标记)。
		logger.S().Warnw("upload complete: create node failed, session kept for retry",
			"uploadId", p.UploadID, "path", sess.FullPath, "err", err)
		return nil, err
	}

	// 6. 清理 Redis 上传会话(含 finalizing 标记)。
	s.cleanupRedis(ctx, p.UploadID, sess.Sha256, userID)

	// 7. 异步触发缩略图 / 转码 / 病毒扫描任务(失败仅告警,不影响上传成功)。
	// 与阶段二重试路径共用一个收口函数,详见 enqueuePostUploadTasks 注释。
	s.enqueuePostUploadTasks(ctx, node, storagePath)

	return node, nil
}

// ============================================================================
// Status — 查询已上传分片(断点续传)
// ============================================================================

// Status 返回指定上传会话已上传的分片索引列表。
// Status 查询已上传分片(仅会话所有者可查:uploadID 为时间有序 Snowflake,
// 缺归属校验时可被枚举读取他人上传位图)。
func (s *UploadService) Status(ctx context.Context, userID int64, uploadID string) ([]int, error) {
	sess, err := s.loadSession(ctx, uploadID)
	if err != nil {
		return nil, err
	}
	if sess.UserID != userID {
		return nil, response.ErrNoPermission
	}
	uploaded, err := s.partsList(ctx, uploadID)
	if err != nil {
		return nil, response.NewApiError(response.ErrCodeDatabaseError, "查询分片位图失败")
	}
	return uploaded, nil
}

// ============================================================================
// Abort — 取消上传并清理临时分片
// ============================================================================

// Abort 删除存储临时分片与 Redis 记录。
func (s *UploadService) Abort(ctx context.Context, userID int64, uploadID string) error {
	sess, err := s.loadSession(ctx, uploadID)
	if err != nil {
		// 会话已不存在,仅清理可能残留的 Redis 键。
		s.cleanupRedis(ctx, uploadID, "", userID)
		return nil
	}
	if sess.UserID != userID {
		return response.ErrNoPermission
	}
	if st, err := s.storageMgr.Get(sess.StorageID); err == nil {
		_ = st.AbortMultipart(ctx, uploadID, sess.StoragePath)
	}
	_ = s.userRepo.IncrementUsedBytes(ctx, userID, -sess.Size) // 释放 Init 时预扣的配额
	s.cleanupRedis(ctx, uploadID, sess.Sha256, userID)
	return nil
}

// ============================================================================
// 内部:节点创建
// ============================================================================

// createFileNode 构造并持久化一个文件节点,返回新节点。
func (s *UploadService) createFileNode(ctx context.Context, userID int64, dirPath, name, fullPath string, size int64, sha, storagePath, storageID string) (*models.Node, error) {
	var parentID *int64
	// 始终解析父目录(含根目录 "/"):根目录节点本身即为上传到根的文件父节点,
	// 否则此类文件 parent_id 为 NULL,而 List 按根节点 id 查子节点会导致它们在根目录列表不可见。
	parent, err := s.nodeRepo.FindByPath(ctx, dirPath)
	if err != nil || parent == nil {
		return nil, response.NewApiError(response.ErrCodeNotFound, "目标目录不存在")
	}
	if !parent.IsDir {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "目标路径不是目录")
	}
	pid := parent.ID
	parentID = &pid
	ext, mimeType := mimeAndExt(name)
	nodeID, err := id.Next()
	if err != nil {
		return nil, fmt.Errorf("upload: generate node id: %w", err)
	}
	node := &models.Node{
		ID:          nodeID,
		ParentID:    parentID,
		Name:        name,
		Path:        fullPath,
		IsDir:       false,
		SizeBytes:   size,
		StoragePath: &storagePath,
		StorageID:   storageID,
		Mime:        &mimeType,
		Ext:         &ext,
		SHA256:      &sha,
		OwnerID:     userID,
	}
	if err := s.nodeRepo.Create(ctx, node); err != nil {
		if isDuplicateKeyErr(err) {
			// 唯一约束冲突(如同名路径),返回 409 语义错误。
			return nil, response.ErrAlreadyExists
		}
		return nil, response.NewApiError(response.ErrCodeDatabaseError, "创建文件节点失败")
	}
	return node, nil
}

// ============================================================================
// 内部:Redis 会话与分片位图
// ============================================================================

// loadSession 从 Redis 读取上传会话。
// 会话结构统一使用 cache.UploadSession(单一事实来源)。
func (s *UploadService) loadSession(ctx context.Context, uploadID string) (*cache.UploadSession, error) {
	var sess cache.UploadSession
	if err := s.cache.GetJSON(ctx, cache.UploadKey(uploadID), &sess); err != nil {
		if errors.Is(err, cache.ErrNil) {
			return nil, response.NewApiError(response.ErrCodeNotFound, "上传会话不存在或已过期")
		}
		return nil, response.NewApiError(response.ErrCodeDatabaseError, "读取上传会话失败")
	}
	return &sess, nil
}

func (s *UploadService) saveSession(ctx context.Context, sess *cache.UploadSession) error {
	return s.cache.SetJSON(ctx, cache.UploadKey(sess.UploadID), sess, s.ttl)
}

// partsList 返回已上传分片索引(升序)。
func (s *UploadService) partsList(ctx context.Context, uploadID string) ([]int, error) {
	vals, err := s.cache.Client().SMembers(ctx, partsKey(uploadID)).Result()
	if err != nil {
		return nil, err
	}
	out := make([]int, 0, len(vals))
	for _, v := range vals {
		if n, err := strconv.Atoi(v); err == nil {
			out = append(out, n)
		}
	}
	sort.Ints(out)
	return out, nil
}

// partsCount 返回已上传分片数量。
func (s *UploadService) partsCount(ctx context.Context, uploadID string) (int, error) {
	n, err := s.cache.Client().SCard(ctx, partsKey(uploadID)).Result()
	if err != nil {
		return 0, err
	}
	return int(n), nil
}

// cleanupRedis 删除上传会话、分片位图、续传索引与 finalizing 标记。
func (s *UploadService) cleanupRedis(ctx context.Context, uploadID, sha string, userID int64) {
	keys := []string{cache.UploadKey(uploadID), partsKey(uploadID), finalizingKey(uploadID)}
	if sha != "" {
		keys = append(keys, resumeKey(userID, sha))
	}
	_, _ = s.cache.Del(ctx, keys...)
}

// finalizingKey 构造 Complete 两阶段标记 key:scloud:upload:finalizing:<uploadId>。
// 值为 "<sha256>|<storagePath>",供建节点失败后的重试恢复使用。
func finalizingKey(uploadID string) string {
	return cache.KeyUpload + ":finalizing:" + uploadID
}

// finalizeNode Complete 阶段二:从 finalizing 标记恢复 sha 与最终 blob 路径,
// 直接创建文件节点并清理会话。配额已在 Init 预扣且未释放,不再操作。
func (s *UploadService) finalizeNode(ctx context.Context, userID int64, uploadID string, sess *cache.UploadSession, finValue string) (*models.Node, error) {
	idx := strings.IndexByte(finValue, '|')
	if idx <= 0 {
		return nil, response.NewApiError(response.ErrCodeDatabaseError, "上传会话状态损坏,请重新上传")
	}
	sha := finValue[:idx]
	storagePath := finValue[idx+1:]
	node, err := s.createFileNode(ctx, userID, sess.Path, sess.Name, sess.FullPath, sess.Size, sha, storagePath, sess.StorageID)
	if err != nil {
		// 仍失败(如目标目录仍不存在):保留会话继续允许重试
		logger.S().Warnw("upload complete retry: create node failed, session kept",
			"uploadId", uploadID, "path", sess.FullPath, "err", err)
		return nil, err
	}
	s.cleanupRedis(ctx, uploadID, sess.Sha256, userID)

	// 与 Complete 首轮路径一致地投递后置任务(缩略图 / 转码 / 病毒扫描)。
	// 此前本分支直接返回,导致"首轮合并成功但建节点失败 → 客户端重试成功"的
	// 文件永远不生成缩略图、在启用 ClamAV 的部署下也永不进入病毒扫描。
	s.enqueuePostUploadTasks(ctx, node, storagePath)
	return node, nil
}

// enqueuePostUploadTasks 在文件上传成功后投递缩略图 / 转码 / 病毒扫描任务。
// 失败仅记日志,不影响上传成功的语义。
//
// 必须由 Complete 的两条返回路径共用:
//   - 首轮路径(合并 → 校验 → 建节点);
//   - 阶段二重试路径(finalizeNode,由 finalizing 标记恢复 sha 与 blob 路径)。
//
// 只挂在一处会让另一条路径静默漏掉后置处理,其中病毒扫描是安全控制而非常规
// 优化 ——— 漏掉意味着带毒文件被当作正常文件长期存放在系统里。
func (s *UploadService) enqueuePostUploadTasks(ctx context.Context, node *models.Node, storagePath string) {
	if s.tasks == nil {
		return
	}
	mimeStr := ""
	if node.Mime != nil {
		mimeStr = *node.Mime
	}

	// 缩略图任务(图片/视频/PDF)
	if err := s.tasks.EnqueueThumbnail(ctx, node.ID, node.StorageID, storagePath, mimeStr); err != nil {
		logger.S().Warnw("enqueue thumbnail failed", "nodeId", node.ID, "err", err)
	}

	// 转码任务(视频文件,且配置启用)
	if s.previewCfg.EnableVidTrans && strings.HasPrefix(mimeStr, "video/") {
		if err := s.tasks.EnqueueTranscode(ctx, node.ID, node.StorageID, storagePath, mimeStr); err != nil {
			logger.S().Warnw("enqueue transcode failed", "nodeId", node.ID, "err", err)
		}
	}

	// 病毒扫描任务(配置了 ClamAV 地址时启用)
	if s.previewCfg.ClamAVAddr != "" {
		if err := s.tasks.EnqueueVirusScan(ctx, node.ID, node.StorageID, storagePath); err != nil {
			logger.S().Warnw("enqueue virus scan failed", "nodeId", node.ID, "err", err)
		}
	}
}

// ============================================================================
// 内部:辅助函数
// ============================================================================

// newUploadID 生成全局唯一的上传会话 ID,形如 "u_<base36>"。
func (s *UploadService) newUploadID() (string, error) {
	n, err := id.Next()
	if err != nil {
		return "", err
	}
	return "u_" + strconv.FormatInt(n, 36), nil
}

// partsKey 构造分片位图 Redis key:scloud:upload:parts:<uploadId>。
func partsKey(uploadID string) string {
	return cache.KeyUpload + ":parts:" + uploadID
}

// resumeKey 构造断点续传索引 Redis key:scloud:upload:resume:<userId>:<sha256>。
func resumeKey(userID int64, sha string) string {
	return fmt.Sprintf("%s:resume:%d:%s", cache.KeyUpload, userID, sha)
}

// totalParts 计算分片总数,size<=0 时按 1 片处理(空文件)。
func totalParts(size, chunk int64) int {
	if size <= 0 {
		return 1
	}
	t := int((size + chunk - 1) / chunk)
	if t == 0 {
		t = 1
	}
	return t
}

// storagePathFromVirtual 将虚拟路径转为存储路径(去掉前导 /)。
// 磁盘上的文件直接使用真实文件名,如 /home/1/test.txt -> home/1/test.txt
func storagePathFromVirtual(fullPath string) string {
	return strings.TrimPrefix(fullPath, "/")
}

// blobPath 返回内容寻址存储路径: blobs/<sha[:2]>/<sha>。
//
// 路径不含扩展名:同一 sha 恒映射同一路径,避免同一内容因原始文件名后缀不同
// 而被重复存储(秒传/去重依赖路径相等)。
//
// MIME 不依赖存储路径后缀:下载响应头由 sc_nodes.mime 决定
// (download_service.mimeTypeOf → Content-Type),预览/缩略图同样取节点 mime,
// 因此去掉扩展名不影响 Content-Type 推断。
//
// 兼容性:秒传命中基于 DB 记录的 storage_path(FindBySha256 → hit.StoragePath)
// 而非现算路径;去重扫描跳过已是 "blobs/" 前缀的节点。故历史上带扩展名的 blob
// 不会被迁移或失联,新上传统一落到无后缀路径,存量与增量自然共存。
func blobPath(sha string) string {
	if len(sha) >= 2 {
		return "blobs/" + sha[:2] + "/" + sha
	}
	return "blobs/" + sha
}

// allPartsPresent 判断 0..total-1 是否全部出现在 uploaded 中。
func allPartsPresent(uploaded []int, total int) bool {
	if len(uploaded) < total {
		return false
	}
	seen := make(map[int]bool, len(uploaded))
	for _, i := range uploaded {
		seen[i] = true
	}
	for i := 0; i < total; i++ {
		if !seen[i] {
			return false
		}
	}
	return true
}

// sanitizeName 校验并规范化文件名(不做静默改写)。
//
// 实现已收敛到 pkgpath.ValidateName:原先本函数与 file_service 的 Mkdir、
// operation_service 的 Rename 各有一份校验,后两份漏掉了 NUL 与控制字符,
// 导致 mkdir 传 "a\u0000b" 直达 PostgreSQL 被拒并以 HTTP 500 暴露,而
// "a\rb"/"a\nb"/"a\tb" 被原样入库(Windows/NTFS 上根本无法落盘)。
// 保留本函数只为让上传链路的调用点语义清晰,实际判定统一走同一份实现。
//
// 语义仍是"要么原样接受、要么判非法",**不做静默改写**:
// 旧实现先把 `\` 替换成 `/` 再取 Base,于是 "he\shescape.txt" 会被悄悄变成
// "shescape.txt" —— 用户按原名找不到自己的文件,而服务端毫无提示。
func sanitizeName(name string) string {
	return pkgpath.ValidateName(name)
}

// mimeAndExt 由文件名推断扩展名与 MIME 类型。
func mimeAndExt(name string) (ext, mimeType string) {
	ext = strings.ToLower(pkgpath.Ext(name))
	if ext == "" {
		return "", pkglmime.DefaultMIME
	}
	if t := stdmime.TypeByExtension(ext); t != "" {
		return ext, t
	}
	return ext, pkglmime.DefaultMIME
}

// ============================================================================
// NodeToDTO — models.Node -> response.FileNodeDTO(供 handler 复用)
// ============================================================================

// NodeToDTO 将节点模型转换为文件节点 DTO,perms 为当前用户权限掩码。
func NodeToDTO(n *models.Node, perms int) response.FileNodeDTO {
	dto := response.FileNodeDTO{
		ID:        strconv.FormatInt(n.ID, 10),
		Name:      n.Name,
		Path:      n.Path,
		Type:      "file",
		Size:      n.SizeBytes,
		Perms:     perms,
		OwnerID:   strconv.FormatInt(n.OwnerID, 10),
		UpdatedAt: n.UpdatedAt.Format(time.RFC3339),
		CreatedAt: n.CreatedAt.Format(time.RFC3339),
	}
	if n.IsDir {
		dto.Type = "dir"
	}
	if n.Mime != nil {
		dto.MIME = *n.Mime
	}
	if n.Ext != nil {
		dto.Ext = *n.Ext
	}
	return dto
}
