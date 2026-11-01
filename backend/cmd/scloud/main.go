// Command scloud 是 SCloud 后端主进程,集成 HTTP + WebDAV + asynq worker。
//
// 启动流程:加载 config → 初始化 logger/db/cache/storage → 构造 repo → service →
// handler → 注册路由 → 启动 HTTP + WebDAV + asynq worker → 等待信号 → 优雅关闭。
//
// 独立进程(scloud-scanner / scloud-stats / scloud-indexer)有各自的 main.go,不在本文件范围。
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"go.uber.org/zap"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"scloud/internal/cache"
	"scloud/internal/config"

	"scloud/internal/database"
	httpserver "scloud/internal/http"
	"scloud/internal/http/handler"
	"scloud/internal/http/middleware"
	"scloud/internal/http/response"
	"scloud/internal/http/router"
	"scloud/internal/models"
	"scloud/internal/monitor"
	"scloud/internal/pkg/crypto"
	"scloud/internal/pkg/daemonauth"
	"scloud/internal/pkg/hotsetting"
	"scloud/internal/pkg/id"
	"scloud/internal/pkg/logger"
	usernameutil "scloud/internal/pkg/username"
	"scloud/internal/repository"
	"scloud/internal/service"
	"scloud/internal/storage"
	_ "scloud/internal/storage/drivers"
	"scloud/internal/tasks"
	taskdefs "scloud/internal/tasks/tasks"
	"scloud/internal/version"
	"scloud/internal/webdav"
)

// ============================================================================
// 适配器类型 — DI 桥接层
//
// 以下适配器将已有实现桥接到 service 层定义的跨模块接口,
// 避免修改任何不属于本任务范围的文件。
// ============================================================================

// ---------------------------------------------------------------------------
// settingRepoImpl — repository.SettingRepository 的 GORM 内联实现
// ---------------------------------------------------------------------------

type settingRepoImpl struct{ db *gorm.DB }

func (r *settingRepoImpl) Get(ctx context.Context, key string) (*models.Setting, error) {
	var s models.Setting
	// 使用 map 条件而非反引号 `key` 列引用——后者在 PostgreSQL 下是语法错误。
	if err := r.db.WithContext(ctx).Where(map[string]any{"key": key}).First(&s).Error; err != nil {
		if err == gorm.ErrRecordNotFound {
			return nil, gorm.ErrRecordNotFound
		}
		return nil, fmt.Errorf("settingRepo: Get: %w", err)
	}
	return &s, nil
}

func (r *settingRepoImpl) GetAll(ctx context.Context) ([]*models.Setting, error) {
	var list []*models.Setting
	if err := r.db.WithContext(ctx).Find(&list).Error; err != nil {
		return nil, fmt.Errorf("settingRepo: GetAll: %w", err)
	}
	return list, nil
}

func (r *settingRepoImpl) Set(ctx context.Context, s *models.Setting) error {
	return r.db.WithContext(ctx).Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "key"}},
		DoUpdates: clause.AssignmentColumns([]string{"value"}),
	}).Create(s).Error
}

func (r *settingRepoImpl) Delete(ctx context.Context, key string) error {
	// 使用 map 条件而非反引号 `key` 列引用——后者在 PostgreSQL 下是语法错误。
	return r.db.WithContext(ctx).Where(map[string]any{"key": key}).Delete(&models.Setting{}).Error
}

// ---------------------------------------------------------------------------
// permCheckerAdapter — 桥接 service.PermissionChecker(以 userID 调用)
// ---------------------------------------------------------------------------

type permCheckerAdapter struct {
	permSvc  *service.PermissionService
	userRepo repository.UserRepository
}

func (a *permCheckerAdapter) Check(ctx context.Context, userID int64, nodePath string, perm int) error {
	user, err := a.userRepo.FindByID(ctx, userID)
	if err != nil || user == nil {
		return fmt.Errorf("permChecker: user %d not found: %w", userID, err)
	}
	return a.permSvc.Check(ctx, &service.UserContext{UserID: userID, Role: user.Role}, nodePath, perm)
}

// CheckNodes 批量版本:只取一次用户,交给 PermissionService 的批量权限计算,
// 避免 zip 前置校验等场景的逐节点 N+1(见 PermissionChecker 接口说明)。
func (a *permCheckerAdapter) CheckNodes(ctx context.Context, userID int64, nodes []*models.Node, perm int) error {
	if len(nodes) == 0 {
		return nil
	}
	user, err := a.userRepo.FindByID(ctx, userID)
	if err != nil || user == nil {
		return fmt.Errorf("permChecker: user %d not found: %w", userID, err)
	}
	return a.permSvc.CheckNodes(ctx, &service.UserContext{UserID: userID, Role: user.Role}, nodes, perm)
}

// ---------------------------------------------------------------------------
// nodePermCheckerAdapter — 桥接 service.NodePermissionChecker(以 node 调用)
// ---------------------------------------------------------------------------

type nodePermCheckerAdapter struct {
	permSvc  *service.PermissionService
	userRepo repository.UserRepository
}

func (a *nodePermCheckerAdapter) Check(ctx context.Context, userID int64, node *models.Node, perm int) error {
	user, err := a.userRepo.FindByID(ctx, userID)
	if err != nil || user == nil {
		return fmt.Errorf("nodePermChecker: user %d not found: %w", userID, err)
	}
	return a.permSvc.Check(ctx, &service.UserContext{UserID: userID, Role: user.Role}, node.Path, perm)
}

// ---------------------------------------------------------------------------
// fileNodeServiceAdapter — 桥接 service.FileNodeService(预览/缩略图/文本编辑)
// ---------------------------------------------------------------------------

type fileNodeServiceAdapter struct {
	nodeRepo         repository.NodeRepository
	storageMgr       storage.Manager
	defaultStorageID string
	userRepo         repository.UserRepository
	versionRepo      repository.VersionRepository
	db               *gorm.DB
}

func (a *fileNodeServiceAdapter) GetNodeByPath(ctx context.Context, path string) (*models.Node, error) {
	return a.nodeRepo.FindByPath(ctx, path)
}

func (a *fileNodeServiceAdapter) OpenContent(ctx context.Context, node *models.Node) (io.ReadCloser, int64, string, error) {
	store, err := a.storageMgr.Get(node.StorageID)
	if err != nil {
		return nil, 0, "", fmt.Errorf("fileNodeService: get storage %s: %w", node.StorageID, err)
	}
	if node.StoragePath == nil {
		return nil, 0, "", fmt.Errorf("fileNodeService: node %d has nil storage_path", node.ID)
	}
	rc, info, err := store.Get(ctx, *node.StoragePath)
	if err != nil {
		return nil, 0, "", fmt.Errorf("fileNodeService: open content: %w", err)
	}
	size := int64(0)
	mime := ""
	if info != nil {
		size = info.Size
		mime = info.MIME
	}
	if node.Mime != nil && *node.Mime != "" {
		mime = *node.Mime
	}
	return rc, size, mime, nil
}

func (a *fileNodeServiceAdapter) RangeContent(ctx context.Context, node *models.Node, off, length int64) (io.ReadCloser, error) {
	store, err := a.storageMgr.Get(node.StorageID)
	if err != nil {
		return nil, fmt.Errorf("fileNodeService: get storage %s: %w", node.StorageID, err)
	}
	if node.StoragePath == nil {
		return nil, fmt.Errorf("fileNodeService: node %d has nil storage_path", node.ID)
	}
	return store.RangeGet(ctx, *node.StoragePath, off, length)
}

func (a *fileNodeServiceAdapter) PutContent(ctx context.Context, node *models.Node, content []byte) (string, int64, error) {
	sha := crypto.SHA256Hex(content)
	size := int64(len(content))

	store, err := a.storageMgr.Get(node.StorageID)
	if err != nil {
		return "", 0, fmt.Errorf("fileNodeService: get storage %s: %w", node.StorageID, err)
	}
	mime := ""
	if node.Mime != nil {
		mime = *node.Mime
	}
	// 内容寻址:新内容必须写入 blobPath(newSHA),绝不能覆盖旧 StoragePath——
	// 同一 blob 可能被秒传副本共享,覆盖会造成静默数据破坏。
	newPath := blobPathFor(sha)
	if err := store.Put(ctx, newPath, bytes.NewReader(content), size, mime); err != nil {
		return "", 0, fmt.Errorf("fileNodeService: put content: %w", err)
	}
	return sha, size, nil
}

func (a *fileNodeServiceAdapter) ApplyEdit(ctx context.Context, node *models.Node, newSize int64, newSHA256 string, editorID int64) error {
	oldSize := node.SizeBytes
	oldUpdatedAt := node.UpdatedAt
	var oldSHA, oldPath string
	if node.SHA256 != nil {
		oldSHA = *node.SHA256
	}
	if node.StoragePath != nil {
		oldPath = *node.StoragePath
	}

	// 乐观锁 CAS 更新:仅在 updated_at 与读取时一致时写入,
	// 避免"读-改-写"竞态下覆盖其他并发修改(与 PutContent 写入的
	// 新 blob 路径保持一致,旧 blob 交由 BlobGC 清理)。
	sha := newSHA256
	newPath := blobPathFor(sha)
	res := a.db.WithContext(ctx).Model(&models.Node{}).
		Where("id = ? AND updated_at = ?", node.ID, oldUpdatedAt).
		Updates(map[string]any{
			"size_bytes":   newSize,
			"sha256":       sha,
			"storage_path": newPath,
			"updated_at":   time.Now(),
		})
	if res.Error != nil {
		return fmt.Errorf("fileNodeService: apply edit update node: %w", res.Error)
	}
	if res.RowsAffected == 0 {
		return response.NewApiError(response.ErrCodeFileConflict, "文件已被其他操作修改,请刷新后重试")
	}
	// 同步内存态,供调用方继续使用
	node.SizeBytes = newSize
	node.SHA256 = &sha
	node.StoragePath = &newPath
	node.UpdatedAt = time.Now()

	// 调整配额差值:增长需经原子条件校验(配额不足则回滚节点内容更新);
	// 缩小直接扣减。配额失败不再仅打日志吞掉。
	//
	// 计费对象是**编辑者(editorID)**而不是文件属主:
	// 共享/协作场景下文件属主可能是别人,若把他人写入的体积记在属主账上,
	// 任何被授予写权限的人都能把属主的配额写到爆,而自己分文不计
	// —— 既无法追责,也让"配额"失去对写入者的约束作用。
	// 自编辑(editorID == node.OwnerID)时行为与原先完全一致。
	billedUserID := editorID
	if billedUserID == 0 {
		// 取不到编辑者(如系统任务)时退回属主,避免配额账目出现"无人承担"的空洞。
		billedUserID = node.OwnerID
	}
	delta := newSize - oldSize
	if delta != 0 {
		if delta > 0 {
			quota := int64(0)
			if owner, findErr := a.userRepo.FindByID(ctx, billedUserID); findErr == nil && owner != nil {
				quota = owner.QuotaBytes
			}
			ok, qErr := a.userRepo.TryIncreaseUsedBytes(ctx, billedUserID, delta, quota)
			if qErr != nil {
				return fmt.Errorf("fileNodeService: adjust quota failed: %w", qErr)
			}
			if !ok {
				// 回滚节点内容更新(恢复 CAS 前快照),保持元数据与配额一致
				rb := a.db.WithContext(ctx).Model(&models.Node{}).
					Where("id = ?", node.ID).
					Updates(map[string]any{
						"size_bytes":   oldSize,
						"sha256":       oldSHA,
						"storage_path": oldPath,
						"updated_at":   time.Now(),
					})
				if rb.Error != nil {
					logger.Error("fileNodeService: rollback node after quota failure failed",
						zap.Int64("node_id", node.ID), zap.Error(rb.Error))
				}
				return response.NewApiError(response.ErrCodeQuotaExceeded, "存储配额不足,编辑未生效")
			}
		} else {
			// 缩小同样退给编辑者:与增长保持成对,否则反复编辑会单向消耗属主配额。
			if err := a.userRepo.IncrementUsedBytes(ctx, billedUserID, delta); err != nil {
				return fmt.Errorf("fileNodeService: adjust quota failed: %w", err)
			}
		}
	}
	return nil
}

func (a *fileNodeServiceAdapter) SaveVersion(ctx context.Context, node *models.Node, oldContent []byte, editorID int64) error {
	sha := crypto.SHA256Hex(oldContent)
	size := int64(len(oldContent))

	// 将旧内容存入存储(版本路径:.versions/<nodeID>/<sha256>)
	store, err := a.storageMgr.Get(node.StorageID)
	if err != nil {
		return fmt.Errorf("fileNodeService: save version get storage: %w", err)
	}
	versionPath := fmt.Sprintf(".versions/%d/%s", node.ID, sha)
	if err := store.Put(ctx, versionPath, bytes.NewReader(oldContent), size, ""); err != nil {
		return fmt.Errorf("fileNodeService: save version put: %w", err)
	}

	// 创建版本记录
	vid, err := id.Next()
	if err != nil {
		return fmt.Errorf("fileNodeService: generate version id: %w", err)
	}
	ver := &models.NodeVersion{
		ID:          vid,
		NodeID:      node.ID,
		SHA256:      sha,
		StoragePath: versionPath,
		SizeBytes:   &size,
		CreatedBy:   &editorID,
	}
	if err := a.versionRepo.Create(ctx, ver); err != nil {
		return fmt.Errorf("fileNodeService: save version create: %w", err)
	}
	return nil
}

func (a *fileNodeServiceAdapter) InvalidateThumbnails(ctx context.Context, node *models.Node) error {
	// 缩略图缓存统一存放在默认存储后端(与 GetThumbnailCache/PutThumbnailCache 一致)。
	store, err := a.storageMgr.Get(a.defaultStorageID)
	if err != nil {
		return nil // best-effort,忽略错误
	}
	// 按 thumbnail_service.thumbKey 的真实格式(.thumbnails/<sha256>_<size>.png)
	// 只删除该 sha 前缀的条目,避免全量删除所有缩略图。
	if node.SHA256 == nil || *node.SHA256 == "" {
		return nil
	}
	prefix := ".thumbnails/" + *node.SHA256 + "_"
	ch, err := store.List(ctx, ".thumbnails/", false)
	if err != nil {
		return nil
	}
	for entry := range ch {
		if entry.Err != nil {
			break
		}
		// local/S3 驱动的 List 返回路径均包含 .thumbnails/ 前缀。
		if strings.HasPrefix(entry.Path, prefix) {
			_ = store.Delete(ctx, entry.Path)
		}
	}
	return nil
}

func (a *fileNodeServiceAdapter) GetThumbnailCache(ctx context.Context, key string) (io.ReadCloser, bool, error) {
	store, err := a.storageMgr.Get(a.defaultStorageID)
	if err != nil {
		return nil, false, nil
	}
	rc, _, err := store.Get(ctx, key)
	if err != nil {
		if err == storage.ErrNotFound {
			return nil, false, nil
		}
		return nil, false, nil // best-effort
	}
	return rc, true, nil
}

func (a *fileNodeServiceAdapter) PutThumbnailCache(ctx context.Context, key string, r io.Reader, size int64) error {
	store, err := a.storageMgr.Get(a.defaultStorageID)
	if err != nil {
		return fmt.Errorf("fileNodeService: put thumbnail cache get storage: %w", err)
	}
	return store.Put(ctx, key, r, size, "image/png")
}

// nodeExt 返回节点的扩展名(带前导点,如 ".txt"),可为空。
func nodeExt(node *models.Node) string {
	if node.Ext != nil {
		return *node.Ext
	}
	return ""
}

// blobPathFor 返回内容寻址存储路径: blobs/<sha[:2]>/<sha>(无扩展名)。
// 与 upload_service.blobPath 保持一致(多节点共享同一 blob 的前提);
// 扩展名与 MIME 由节点元数据决定,不参与路径。
func blobPathFor(sha string) string {
	if len(sha) >= 2 {
		return "blobs/" + sha[:2] + "/" + sha
	}
	return "blobs/" + sha
}

// daemonBaseURL 把独立进程的监听地址归一化为可访问的 HTTP base URL。
// 兼容三种配置形式:
//   - ":8091"          仅端口(默认绑定回环)→ http://127.0.0.1:8091
//   - "127.0.0.1:8091" 显式地址 → 原样使用
//   - "0.0.0.0:8091"   通配地址不能作为访问目标 → 回落 127.0.0.1
//
// 此前实现是裸拼 "http://localhost"+addr,只能处理 ":port" 形式;
// 监听地址改为回环默认值后必须归一化,否则会拼出 http://localhost127.0.0.1:8091。
func daemonBaseURL(listenAddr string) string {
	addr := strings.TrimSpace(listenAddr)
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		// 非法格式(如缺端口)保持原样,交由健康探测/请求失败暴露配置问题。
		return "http://" + addr
	}
	switch host {
	case "", "0.0.0.0", "::", "[::]":
		host = "127.0.0.1"
	}
	return "http://" + net.JoinHostPort(host, port)
}

// ---------------------------------------------------------------------------
// nodeStorageStatCheckerAdapter — 桥接 service.NodeStorageStatChecker
// (删除存储后端引用检查 / 最后管理员保护)
// ---------------------------------------------------------------------------

type nodeStorageStatCheckerAdapter struct{ db *gorm.DB }

func (a *nodeStorageStatCheckerAdapter) CountNodesByStorageID(ctx context.Context, storageID string) (int64, error) {
	var n int64
	if err := a.db.WithContext(ctx).Model(&models.Node{}).
		Where("storage_id = ? AND deleted_at IS NULL", storageID).
		Count(&n).Error; err != nil {
		return 0, fmt.Errorf("nodeStorageStatChecker: count by storage: %w", err)
	}
	return n, nil
}

func (a *nodeStorageStatCheckerAdapter) CountAdminUsers(ctx context.Context) (int64, error) {
	var n int64
	if err := a.db.WithContext(ctx).Model(&models.User{}).
		Where("role = ?", "admin").
		Count(&n).Error; err != nil {
		return 0, fmt.Errorf("nodeStorageStatChecker: count admins: %w", err)
	}
	return n, nil
}

// ---------------------------------------------------------------------------
// teamSpaceRootCheckerAdapter — 桥接 service.TeamSpaceRootChecker
// (团队空间根目录的删除/移动/重命名保护)
// ---------------------------------------------------------------------------

type teamSpaceRootCheckerAdapter struct {
	repo repository.TeamSpaceRepository
}

// IsTeamSpaceRoot 判断路径是否为某个团队空间的根目录。
// 查询失败按"错误"返回(而非 false):调用方(fail-closed)会把查不清当作受保护处理。
func (a *teamSpaceRootCheckerAdapter) IsTeamSpaceRoot(ctx context.Context, path string) (bool, error) {
	_, err := a.repo.FindByRootPath(ctx, path)
	if err == nil {
		return true, nil
	}
	if err == gorm.ErrRecordNotFound {
		return false, nil
	}
	return false, fmt.Errorf("teamSpaceRootChecker: %w", err)
}

// ---------------------------------------------------------------------------
// webdavContentLengthMiddleware — 注入请求 Content-Length 到 context,
// 供 webdav/fs.go 在 PUT 中断时校验已写字节数与声明长度一致
// ---------------------------------------------------------------------------

type webdavContentLengthMiddleware struct{ next http.Handler }

// ServeHTTP 仅对真正"请求体即文件内容"的方法(PUT)注入 Content-Length 到 context,
// 供 webdav/fs.go 在上传中断时校验已写字节数与声明长度一致。
//
// 关键点:COPY/MOVE 等方法的请求本身没有文件体(Content-Length 为 0),但其目标
// 节点会由 x/net/webdav 以内部 Write 接收源文件内容。若对所有方法都注入
// Content-Length,openWrite 会按"期望 0 字节"去校验 COPY 的目标写入,导致
// "body size mismatch / unexpected EOF" → COPY 返回 500、MOVE 连带失败、大文件
// 复制被截断。因此仅 PUT 注入,其余方法留给 openWrite 自行按实际写入长度处理。
func (m *webdavContentLengthMiddleware) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPut && r.ContentLength >= 0 {
		r = r.WithContext(webdav.WithContentLength(r.Context(), r.ContentLength))
	}
	m.next.ServeHTTP(w, r)
}

// ---------------------------------------------------------------------------
// thumbnailDispatcherAdapter — 桥接 service.TaskDispatcher
// ---------------------------------------------------------------------------

type thumbnailDispatcherAdapter struct{ client *tasks.Client }

func (a *thumbnailDispatcherAdapter) EnqueueThumbnail(ctx context.Context, nodeID int64, storageID, storagePath, mime string) error {
	return a.client.EnqueueThumbnail(ctx, taskdefs.ThumbnailPayload{
		NodeID:      nodeID,
		StorageID:   storageID,
		StoragePath: storagePath,
		Mime:        mime,
	})
}

func (a *thumbnailDispatcherAdapter) EnqueueTranscode(ctx context.Context, nodeID int64, storageID, storagePath, mime string) error {
	return a.client.EnqueueTranscode(ctx, taskdefs.TranscodePayload{
		NodeID:      nodeID,
		StorageID:   storageID,
		StoragePath: storagePath,
		Mime:        mime,
	})
}

func (a *thumbnailDispatcherAdapter) EnqueueVirusScan(ctx context.Context, nodeID int64, storageID, storagePath string) error {
	return a.client.EnqueueVirusScan(ctx, taskdefs.VirusScanPayload{
		NodeID:      nodeID,
		StorageID:   storageID,
		StoragePath: storagePath,
	})
}

// ---------------------------------------------------------------------------
// webdavTaskDispatcherAdapter — WebDAV 上传接入异步任务管线
// ---------------------------------------------------------------------------

// webdavTaskDispatcherAdapter 为 WebDAV 上传路径提供任务管线适配:
// 缩略图直接入队;病毒扫描仅在配置了 ClamAV 地址后入队
// (与 REST 上传路径 upload_service 的判断保持一致)。
type webdavTaskDispatcherAdapter struct {
	client     *tasks.Client
	clamAVAddr string
}

func (a *webdavTaskDispatcherAdapter) EnqueueThumbnail(ctx context.Context, nodeID int64, storageID, storagePath, mime string) error {
	return a.client.EnqueueThumbnail(ctx, taskdefs.ThumbnailPayload{
		NodeID:      nodeID,
		StorageID:   storageID,
		StoragePath: storagePath,
		Mime:        mime,
	})
}

func (a *webdavTaskDispatcherAdapter) EnqueueVirusScan(ctx context.Context, nodeID int64, storageID, storagePath string) error {
	if a.clamAVAddr == "" {
		return nil // 未配置 ClamAV,不入队(与 REST 路径一致)
	}
	return a.client.EnqueueVirusScan(ctx, taskdefs.VirusScanPayload{
		NodeID:      nodeID,
		StorageID:   storageID,
		StoragePath: storagePath,
	})
}

// ---------------------------------------------------------------------------
// manualCleanupRunnerAdapter — 手动触发清理:复用定时任务的同一个 handler
// ---------------------------------------------------------------------------

// manualCleanupRunnerAdapter 把 tasks.CleanupHandler 适配成 service.CleanupRunner。
//
// 关键是**复用同一个实例**:手动触发与定时任务必须完全同口径(同样的仓储、
// 同样的保留天数读取、同样的批大小),否则"手动跑一次没事、定时任务却出错"
// 这类问题会变成谁都复现不了的悬案。
type manualCleanupRunnerAdapter struct{ h *taskdefs.CleanupHandler }

func (a *manualCleanupRunnerAdapter) RunCleanup(ctx context.Context) (service.CleanupReport, error) {
	res := a.h.RunCleanup(ctx, time.Now())
	rep := service.CleanupReport{
		Shares:       res.Shares,
		Orphans:      res.Orphans,
		Sessions:     res.Sessions,
		SecurityLogs: res.SecurityLogs,
		ShareVisits:  res.ShareVisits,
		Interrupted:  res.Interrupted,
	}
	for _, f := range res.Failed {
		rep.Failed = append(rep.Failed, f.Name)
	}
	// 子任务失败不在这里返回 error:清理的子任务互不相干,要让操作者看到
	// 成功那几条的结果,而不是被一条失败挡回 500(见 CleanupReport.Failed)。
	return rep, nil
}

// ---------------------------------------------------------------------------
// redisCleanupLockerAdapter — 跨实例的清理互斥锁
// ---------------------------------------------------------------------------

type redisCleanupLockerAdapter struct{ r *cache.Redis }

func (a *redisCleanupLockerAdapter) TryLock(ctx context.Context, key string, ttl time.Duration) (bool, error) {
	return a.r.SetNX(ctx, key, time.Now().UnixNano(), ttl)
}

func (a *redisCleanupLockerAdapter) Unlock(ctx context.Context, key string) error {
	_, err := a.r.Del(ctx, key)
	return err
}

// ---------------------------------------------------------------------------
// cleanupShareRepoAdapter — 为 cleanup 任务提供 FindExpired 查询
// ---------------------------------------------------------------------------

type cleanupShareRepoAdapter struct{ db *gorm.DB }

func (a *cleanupShareRepoAdapter) FindExpired(ctx context.Context, before time.Time, limit int) ([]*models.Share, error) {
	var list []*models.Share
	err := a.db.WithContext(ctx).
		Where("expire_at IS NOT NULL AND expire_at < ?", before).
		Limit(limit).Find(&list).Error
	return list, err
}

func (a *cleanupShareRepoAdapter) Delete(ctx context.Context, id int64) error {
	return a.db.WithContext(ctx).Delete(&models.Share{}, "id = ?", id).Error
}

// ---------------------------------------------------------------------------
// cleanupSessionRepoAdapter — 为 cleanup 任务提供 FindExpired 查询
// ---------------------------------------------------------------------------

type cleanupSessionRepoAdapter struct{ db *gorm.DB }

func (a *cleanupSessionRepoAdapter) FindExpired(ctx context.Context, before time.Time, limit int) ([]*models.Session, error) {
	var list []*models.Session
	err := a.db.WithContext(ctx).
		Where("expires_at < ?", before).
		Limit(limit).Find(&list).Error
	return list, err
}

func (a *cleanupSessionRepoAdapter) Delete(ctx context.Context, id string) error {
	return a.db.WithContext(ctx).Delete(&models.Session{}, "id = ?", id).Error
}

// ---------------------------------------------------------------------------
// cleanupSecurityLogRepoAdapter / cleanupShareVisitRepoAdapter
// — 为 cleanup 任务提供日志类数据的"按时间批量删除"能力
//
// 删除语句采用 "DELETE ... WHERE id IN (SELECT id ... LIMIT ?)" 子查询而非
// DELETE ... LIMIT:后者在 SQLite 与 PostgreSQL 语法不一致,子查询两者均支持。
// ---------------------------------------------------------------------------

type cleanupSecurityLogRepoAdapter struct{ db *gorm.DB }

func (a *cleanupSecurityLogRepoAdapter) DeleteOlderThan(ctx context.Context, before time.Time, limit int) (int, error) {
	res := a.db.WithContext(ctx).Exec(
		"DELETE FROM sc_security_logs WHERE id IN (SELECT id FROM sc_security_logs WHERE created_at < ? LIMIT ?)",
		before, limit,
	)
	if res.Error != nil {
		return 0, res.Error
	}
	return int(res.RowsAffected), nil
}

type cleanupShareVisitRepoAdapter struct{ db *gorm.DB }

func (a *cleanupShareVisitRepoAdapter) DeleteOlderThan(ctx context.Context, before time.Time, limit int) (int, error) {
	res := a.db.WithContext(ctx).Exec(
		"DELETE FROM sc_share_visits WHERE id IN (SELECT id FROM sc_share_visits WHERE visited_at < ? LIMIT ?)",
		before, limit,
	)
	if res.Error != nil {
		return 0, res.Error
	}
	return int(res.RowsAffected), nil
}

// ---------------------------------------------------------------------------
// orgSyncBatchRepoAdapter — 为 org_sync 提供批量用户/组关系读写,消除逐用户 N+1
// ---------------------------------------------------------------------------

type orgSyncBatchRepoAdapter struct{ db *gorm.DB }

// FindUsersByIDs 批量查询用户,返回 id → user 映射。
func (a *orgSyncBatchRepoAdapter) FindUsersByIDs(ctx context.Context, ids []int64) (map[int64]*models.User, error) {
	out := make(map[int64]*models.User, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	var users []*models.User
	if err := a.db.WithContext(ctx).Where("id IN ?", ids).Find(&users).Error; err != nil {
		return nil, fmt.Errorf("orgSyncBatch: find users: %w", err)
	}
	for _, u := range users {
		out[u.ID] = u
	}
	return out, nil
}

// FindGroupIDsByUserIDs 批量查询多个用户的组 ID,返回 userID → []groupID。
// 仅返回存在组关系的 userID(空关系由调用方补齐)。
func (a *orgSyncBatchRepoAdapter) FindGroupIDsByUserIDs(ctx context.Context, userIDs []int64) (map[int64][]int64, error) {
	out := make(map[int64][]int64, len(userIDs))
	if len(userIDs) == 0 {
		return out, nil
	}
	type userGroupRow struct {
		UserID  int64
		GroupID int64
	}
	var rows []userGroupRow
	if err := a.db.WithContext(ctx).Table("sc_user_groups").
		Select("user_id, group_id").
		Where("user_id IN ?", userIDs).
		Find(&rows).Error; err != nil {
		return nil, fmt.Errorf("orgSyncBatch: find user groups: %w", err)
	}
	for _, r := range rows {
		out[r.UserID] = append(out[r.UserID], r.GroupID)
	}
	return out, nil
}

// AddUserToGroups 批量新增用户-组关系(已存在的忽略)。
func (a *orgSyncBatchRepoAdapter) AddUserToGroups(ctx context.Context, pairs []taskdefs.UserGroupPair) error {
	if len(pairs) == 0 {
		return nil
	}
	rows := make([]models.UserGroup, 0, len(pairs))
	for _, p := range pairs {
		rows = append(rows, models.UserGroup{UserID: p.UserID, GroupID: p.GroupID})
	}
	if err := a.db.WithContext(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(&rows).Error; err != nil {
		return fmt.Errorf("orgSyncBatch: add user groups: %w", err)
	}
	return nil
}

// RemoveUserFromGroups 批量删除用户-组关系(按 OR 条件分块提交)。
func (a *orgSyncBatchRepoAdapter) RemoveUserFromGroups(ctx context.Context, pairs []taskdefs.UserGroupPair) error {
	if len(pairs) == 0 {
		return nil
	}
	const chunk = 200
	for start := 0; start < len(pairs); start += chunk {
		end := start + chunk
		if end > len(pairs) {
			end = len(pairs)
		}
		var sb strings.Builder
		sb.WriteString("(")
		args := make([]any, 0, (end-start)*2)
		for i, p := range pairs[start:end] {
			if i > 0 {
				sb.WriteString(" OR ")
			}
			sb.WriteString("(user_id = ? AND group_id = ?)")
			args = append(args, p.UserID, p.GroupID)
		}
		sb.WriteString(")")
		if err := a.db.WithContext(ctx).Where(sb.String(), args...).Delete(&models.UserGroup{}).Error; err != nil {
			return fmt.Errorf("orgSyncBatch: remove user groups: %w", err)
		}
	}
	return nil
}

// ---------------------------------------------------------------------------
// virusScanUserLookupAdapter — 为病毒扫描通知器提供节点所有者邮箱查询
// ---------------------------------------------------------------------------

type virusScanUserLookupAdapter struct {
	nodeRepo repository.NodeRepository
	userRepo repository.UserRepository
}

func (a *virusScanUserLookupAdapter) LookupOwnerEmail(ctx context.Context, nodeID int64) (string, string, error) {
	node, err := a.nodeRepo.FindByID(ctx, nodeID)
	if err != nil {
		return "", "", fmt.Errorf("find node %d: %w", nodeID, err)
	}
	user, err := a.userRepo.FindByID(ctx, node.OwnerID)
	if err != nil {
		return "", "", fmt.Errorf("find user %d: %w", node.OwnerID, err)
	}
	email := ""
	if user.Email != nil {
		email = *user.Email
	}
	return email, user.Username, nil
}

// ---------------------------------------------------------------------------
// virusScanQuarantineAdapter — 病毒命中后的节点状态更新(软删除 + 安全日志)
// ---------------------------------------------------------------------------

// virusScanQuarantineAdapter 桥接 tasks.VirusScanNodeQuarantiner。
// 命中病毒时通过 NodeRepository.QuarantineNode 将节点软删除、回退属主配额,
// 并在同一事务写安全日志,避免留下指向已移除对象的幽灵节点导致用户遇到无提示
// 的 404。注意隔离不进回收站:内容已搬去 .quarantine/<nodeID>,不可逆。
type virusScanQuarantineAdapter struct {
	nodeRepo repository.NodeRepositoryExt
}

func (a *virusScanQuarantineAdapter) QuarantineNode(ctx context.Context, nodeID int64, virusName, storagePath string) error {
	return a.nodeRepo.QuarantineNode(ctx, nodeID, virusName, storagePath)
}

// ---------------------------------------------------------------------------
// bootstrapAdminUser — 启动时自动创建初始管理员账户
// ---------------------------------------------------------------------------

// bootstrapAdminUser 在系统启动时检查并创建初始管理员。
// 当配置了 bootstrap.admin_password(或环境变量 SCLOUD_BOOTSTRAP_PASSWORD)且
// 数据库中尚无该用户时,自动创建管理员账户。
//
// 设计:
//   - 若用户名已存在则跳过(不覆盖密码)
//   - 若未配置密码则跳过(允许空库启动,管理员可后续手动创建)
//   - 创建的管理员角色为 admin
//   - 不受 EnableRegister 开关和密码强度校验限制
func bootstrapAdminUser(ctx context.Context, db *gorm.DB, authSvc *service.AuthService, cfg config.BootstrapConfig) {
	if cfg.AdminPassword == "" {
		// 注册默认关闭且注册不产生管理员:空库 + 未配置引导密码时必须给出明确指引,
		// 否则部署完成后无人能登录管理。
		var total int64
		if err := db.WithContext(ctx).Model(&models.User{}).Count(&total).Error; err == nil && total == 0 {
			logger.Warn("bootstrap: 系统中尚无任何用户,且未配置 SCLOUD_BOOTSTRAP_PASSWORD;" +
				"请设置该环境变量后重启,或执行 `scloud create-admin` 创建初始管理员")
		}
		logger.Info("bootstrap: no admin password configured, skipping admin creation")
		return
	}

	username := cfg.AdminUsername
	if username == "" {
		username = "admin"
	}

	// 检查用户是否已存在
	var count int64
	if err := db.WithContext(ctx).Model(&models.User{}).Where("username = ?", username).Count(&count).Error; err != nil {
		logger.Warn("bootstrap: check existing admin failed", zap.Error(err))
		return
	}
	if count > 0 {
		logger.Info("bootstrap: admin user already exists, skipping", zap.String("username", username))
		return
	}

	// 创建管理员:不受注册开关限制,但密码强度必须与 create-admin/注册同口径。
	// 用户名默认 admin(可预知),bootstrap 又是注册关闭时唯一的管理入口,
	// 弱口令等于把管理员账号交给在线爆破。
	if !service.ValidatePasswordStrength(cfg.AdminPassword) {
		logger.Error("bootstrap: admin password does not meet strength policy, skipping admin creation; "+
			"set SCLOUD_BOOTSTRAP_PASSWORD to a strong password or use `scloud create-admin`",
			zap.String("username", username))
		return
	}
	user, err := authSvc.CreateAdmin(ctx, username, cfg.AdminPassword, cfg.AdminEmail)
	if err != nil {
		logger.Error("bootstrap: create admin user failed", zap.String("username", username), zap.Error(err))
		return
	}

	logger.Info("bootstrap: admin user created successfully",
		zap.String("username", username),
		zap.Int64("user_id", user.ID))
}

// ---------------------------------------------------------------------------
// logHotSettingDrift — 热更设置与 config 不一致时告警
// ---------------------------------------------------------------------------
//
// USER_REGISTRATION / VERSIONING_ENABLED 现在以 sc_settings KV 为准、config 作
// 兜底。KV 在建库时由 config 播种,正常情况下二者一致;若运营者之后只改了
// config.yaml 而 KV 已有历史行,实际生效的会是 KV —— 这种"改了配置却没生效"
// 的漂移必须显式暴露,否则排查成本极高(注册门禁尤其敏感:KV 里残留一个
// "true" 就等于把注册打开了)。
func logHotSettingDrift(svc service.SettingService, cfg *config.Config) {
	check := func(key string, cfgVal bool) {
		kv := svc.GetBool(key, cfgVal)
		if kv != cfgVal {
			logger.Warn("hot setting drifts from config: KV takes precedence",
				zap.String("key", key),
				zap.Bool("kvValue", kv),
				zap.Bool("configValue", cfgVal),
				zap.String("hint", "若需让 config.yaml 生效,请删除 sc_settings 中该键或在管理后台改回"),
			)
		}
	}
	check(hotsetting.KeyUserRegistration, cfg.Auth.EnableRegister)
	check(hotsetting.KeyVersioningEnabled, cfg.Versioning.Enabled)
}

// ---------------------------------------------------------------------------
// initSnowflakeID — 初始化 Snowflake ID 生成器
// ---------------------------------------------------------------------------

// initSnowflakeID 从环境变量 SCLOUD_NODE_ID 读取 worker/node id(默认 1,
// 取值范围 [0,1023])并初始化生成器。多实例部署时必须为每个实例配置唯一值,
// 否则不同实例会生成重复 ID。主进程与 create-admin 子命令共用。
func initSnowflakeID() {
	nodeID := int64(1)
	if v := strings.TrimSpace(os.Getenv("SCLOUD_NODE_ID")); v != "" {
		n, convErr := strconv.ParseInt(v, 10, 64)
		if convErr != nil || n < 0 || n > 1023 {
			logger.Fatal("invalid SCLOUD_NODE_ID, want integer in [0,1023]",
				zap.String("value", v), zap.Error(convErr))
		}
		nodeID = n
	}
	if err := id.Init(nodeID); err != nil {
		logger.Fatal("snowflake init failed", zap.Error(err))
	}
}

// ============================================================================
// main
// ============================================================================

func main() {
	// ---- 子命令处理 ----
	// 支持: scloud migrate up | migrate down <n> | migrate version | create-admin
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "migrate":
			runMigrateSubcommand(os.Args[2:])
			return
		case "create-admin":
			runCreateAdminSubcommand(os.Args[2:])
			return
		}
	}

	// ---- 命令行参数 ----
	configFile := flag.String("config", "", "配置文件路径(默认搜索 ./config.yaml)")
	flag.Parse()

	// ---- 版本信息 ----
	logger.Init("development")
	logger.Info("scloud starting", zap.String("version", version.String()))

	// ---- 1. 加载配置 ----
	cfg, err := config.Load(*configFile)
	if err != nil {
		logger.Fatal("config load failed", zap.Error(err))
	}
	if err := cfg.Validate(); err != nil {
		logger.Fatal("config validate failed", zap.Error(err))
	}

	// ---- 2. 初始化 logger(按配置) ----
	logMode := "production"
	if cfg.Log.Level == "debug" || cfg.Log.Level == "development" {
		logMode = "development"
	}
	if err := logger.Init(logMode); err != nil {
		logger.Fatal("logger init failed", zap.Error(err))
	}
	defer logger.Sync()
	logger.Info("config loaded",
		zap.String("db_driver", cfg.DB.Driver),
		zap.String("http_addr", cfg.HTTP.Addr),
		zap.String("webdav_prefix", cfg.WebDAV.Prefix),
	)

	// ---- 3. 初始化 Snowflake ID 生成器 ----
	initSnowflakeID()

	// ---- 4. 初始化数据库 + 迁移 ----
	db, err := database.NewDB(cfg.DB)
	if err != nil {
		logger.Fatal("database init failed", zap.Error(err))
	}
	if err := database.Migrate(db, cfg.DB.Driver); err != nil {
		logger.Fatal("database migrate failed", zap.Error(err))
	}
	logger.Info("database initialized", zap.String("driver", cfg.DB.Driver))

	// ---- 5. 初始化 Redis ----
	// Redis 为必需依赖(会话/限流/权限缓存/WebDAV 锁/上传会话/任务队列),
	// 连接失败不降级,直接终止,避免认证与限流逻辑静默失效。
	redis, err := cache.NewRedis(cfg.Redis)
	if err != nil {
		logger.Fatal("redis unavailable: Redis 为必需依赖(会话/限流/任务队列),请检查 redis.addr 并确保 Redis 服务可用后重启",
			zap.String("addr", cfg.Redis.Addr), zap.Error(err))
	}
	defer redis.Close()
	logger.Info("redis connected", zap.String("addr", cfg.Redis.Addr))

	// ---- 6. 初始化存储管理器 + 注册后端 ----
	masterKey := os.Getenv("SCLOUD_STORAGE_MASTER_KEY")
	storageMgr := storage.NewManager(masterKey)
	ctx := context.Background()

	// 从配置文件注册后端
	defaultStorageID := ""
	for i, b := range cfg.Storage {
		cfgJSON, _ := json.Marshal(b.Config)
		mountPath := config.MountPathForID(b.ID)
		isDefault := i == 0 // 第一个后端为默认
		if isDefault {
			defaultStorageID = b.ID
		}
		if err := storageMgr.Register(ctx, storage.BackendConfig{
			ID:        b.ID,
			Name:      b.Name,
			Driver:    b.Driver,
			Config:    cfgJSON,
			MountPath: mountPath,
			Default:   isDefault,
		}); err != nil {
			logger.Fatal("storage register backend failed",
				zap.String("id", b.ID), zap.Error(err))
		}
	}
	logger.Info("storage manager initialized",
		zap.Strings("backends", storageMgr.StorageIDs()))

	// ---- 7. 构造仓储层 ----
	userRepo := repository.NewUserRepository(db)
	groupRepo := repository.NewGroupRepository(db)
	teamSpaceRepo := repository.NewTeamSpaceRepository(db)
	nodeRepo := repository.NewNodeRepo(db)
	aclRepo := repository.NewACLRepo(db)
	versionRepo := repository.NewVersionRepo(db)
	shareRepo := repository.NewShareRepo(db)
	favRepo := repository.NewFavoriteRepo(db)
	recycleRepo := repository.NewRecycleRepo(db)
	sessionRepo := repository.NewSessionRepository(db)
	appPassRepo := repository.NewAppPasswordRepository(db)
	extIDRepo := repository.NewExternalIdentityRepository(db)
	settingRepo := &settingRepoImpl{db: db}
	storageBackendRepo := repository.NewStorageBackendRepo(db)
	userAppRepo := repository.NewUserAppRepository(db)

	// ---- 8. 构造权限服务 ----
	// userRepo 用于 ACL 授权目标选择器(/principals),是 sc_acl_users 写入的外部入口。
	permSvc := service.NewPermissionService(nodeRepo, aclRepo, groupRepo, userRepo, teamSpaceRepo, redis)

	// ---- 9. 构造适配器 ----
	permChecker := &permCheckerAdapter{permSvc: permSvc, userRepo: userRepo}
	nodePermChecker := &nodePermCheckerAdapter{permSvc: permSvc, userRepo: userRepo}
	fileNodeSvc := &fileNodeServiceAdapter{
		nodeRepo:         nodeRepo,
		storageMgr:       storageMgr,
		defaultStorageID: defaultStorageID,
		userRepo:         userRepo,
		versionRepo:      versionRepo,
		db:               db,
	}

	// ---- 10. 构造业务服务 ----
	settingSvc := service.NewSettingService(settingRepo, redis, cfg)
	userSvc := service.NewUserService(nodeRepo, aclRepo, defaultStorageID, settingSvc)
	secLogRepo := repository.NewSecurityLogRepository(db)
	// 安全日志查询服务(K29):原本 handler 直连 secLogRepo,handler 层因而依赖了
	// 数据层,且"有界计数触顶即下界"这条领域知识被写进 handler。现由 service 承接。
	secLogSvc := service.NewSecurityLogService(secLogRepo)
	authSvc := service.NewAuthService(cfg, userRepo, groupRepo, sessionRepo, appPassRepo, extIDRepo, secLogRepo, redis, userSvc)
	fileSvc := service.NewFileService(nodeRepo, permSvc)
	// permSvc 一并注入:组成员变更后需按用户整体吊销权限缓存
	// (组权限是"入组即得一批目录访问权"的授予路径,撤销必须即时)。
	// teamSpaceDir 把"空间 → 目录节点 → 成员 ACL"落地(nodeRepo + aclRepo + 默认存储)。
	// 以窄接口注入 AdminService,便于单测替换。
	teamSpaceDir := service.NewTeamSpaceDirectory(nodeRepo, aclRepo, defaultStorageID)
	// opSvc 前移到此处:AdminService 删除空间时需经它软删空间根目录子树
	// (TeamSpaceContentRemover)。其依赖(db/nodeRepo/permSvc/recycleRepo/userRepo/
	// versionRepo/storageMgr/defaultStorageID)在此处均已就绪。
	opSvc := service.NewOperationService(db, nodeRepo, permSvc, recycleRepo, userRepo, versionRepo, storageMgr, defaultStorageID,
		&teamSpaceRootCheckerAdapter{repo: teamSpaceRepo})
	// 回收站保留天数(RECYCLE_EXPIRE_DAYS)是管理端可改的热更设置:不注入的话
	// 该键没有任何消费者,软删除恒按 30 天算,改成 7 天也无效。
	opSvc.SetSettingReader(settingSvc)
	adminSvc := service.NewAdminService(userRepo, groupRepo, teamSpaceRepo, teamSpaceDir, opSvc,
		storageBackendRepo, masterKey,
		sessionRepo, redis, &nodeStorageStatCheckerAdapter{db: db}, permSvc,
		userSvc, cfg.Auth.DefaultUserQuota, secLogRepo)

	// 组织同步引擎(与定时任务共用同一套同步逻辑,消除 service/tasks 重复实现)。
	// 仅启用组织同步时创建;驱动初始化失败则保持 nil,手动触发会报告"引擎不可用"。
	var orgSyncHandler *taskdefs.OrgSyncHandler
	if cfg.OrgSync.Enabled {
		orgDriver, err := taskdefs.NewOrgSyncDriver(cfg.OrgSync)
		if err != nil {
			logger.Warn("org sync driver init failed, skipping", zap.Error(err))
		} else {
			// 批量用户/组关系适配器,消除逐用户 N+1 查询。
			orgSyncBatch := &orgSyncBatchRepoAdapter{db: db}
			orgSyncHandler = taskdefs.NewOrgSyncHandler(
				userRepo, groupRepo, extIDRepo, cfg.OrgSync, orgDriver,
				taskdefs.WithOnUserCreated(userSvc.OnUserCreated),
				taskdefs.WithLocker(redis),
				taskdefs.WithSettingChecker(settingSvc),
				taskdefs.WithBatchUserRepo(orgSyncBatch),
				taskdefs.WithBatchGroupRepo(orgSyncBatch),
			)
		}
	}
	orgSyncSvc := service.NewOrgSyncService(cfg, redis, orgSyncHandler)
	shareSvc := service.NewShareService(shareRepo, nodeRepo, userRepo, permSvc, fileSvc, redis, cfg.HTTP.PublicURL)
	favoriteSvc := service.NewFavoriteService(favRepo, nodeRepo, permSvc)
	recycleSvc := service.NewRecycleService(db, recycleRepo, nodeRepo, userRepo, storageMgr)
	// 搜索主引擎:启用 indexer 服务时,主进程把搜索代理到 **indexer 进程自身** 的
	// /search(协议是本项目 {code,data} 包装,而非 Meilisearch 原生 API)。
	// 旧装配把 indexer.dsn(= Meilisearch 地址)当端点传进去,请求必然 404 ——
	// 等于"配了索引也永远搜不到"(known-issues K2 的装配半边)。
	// 是否走索引由 indexer.enabled + listen_addr 决定;indexer.driver 只是
	// indexer 进程选择底层引擎的开关,与主进程无关。
	indexerAPI := ""
	if cfg.Indexer.Enabled && strings.TrimSpace(cfg.Indexer.ListenAddr) != "" {
		indexerAPI = daemonBaseURL(cfg.Indexer.ListenAddr)
	}
	searchDriver := "pg"
	if indexerAPI != "" {
		searchDriver = "indexer"
	}
	searchSvc := service.NewSearchService(searchDriver, db, indexerAPI, 30*time.Second)
	previewSvc := service.NewPreviewService(fileNodeSvc, nodePermChecker, cfg.Preview)
	thumbnailSvc := service.NewThumbnailService(fileNodeSvc, nodePermChecker, cfg.Preview)
	textEditorSvc := service.NewTextEditorService(fileNodeSvc, nodePermChecker, cfg.Preview, cfg.Versioning)

	// ---- 10.1 注入热更设置读取器 ----
	//
	// 管理后台"系统设置"页把 USER_REGISTRATION / VERSIONING_ENABLED 渲染成可编辑
	// 开关,但这两个键此前没有运行期消费者:注册门禁只读 config.Auth.EnableRegister、
	// 版本控制只读 config.Versioning.Enabled,二者都在启动时固化。运营者拨动开关
	// 后毫无效果(known-issues K8 只登记了 USER_REGISTRATION,VERSIONING_ENABLED
	// 是同类但未被登记的一处)。注入后二者以 sc_settings KV 为准,config 作兜底。
	//
	// 由于 KV 优先,启动时若 KV 与 config 不一致会打出 WARN —— 这种情况通常来自
	// 历史遗留的 KV 行(改了 config.yaml 但 KV 未同步),需要运营者留意实际生效值。
	authSvc.SetSettingReader(settingSvc)
	textEditorSvc.SetSettingReader(settingSvc)
	logHotSettingDrift(settingSvc, cfg)

	// ---- 11. 构造 asynq client ----
	taskClient := tasks.NewClient(cfg.Redis)
	defer taskClient.Close()

	thumbnailDispatcher := &thumbnailDispatcherAdapter{client: taskClient}

	downloadSvc := service.NewDownloadService(
		nodeRepo, storageMgr, permChecker, shareSvc, 10000,
	)
	uploadSvc := service.NewUploadService(
		nodeRepo, userRepo, storageMgr, redis, permChecker,
		thumbnailDispatcher, cfg.Upload, cfg.Preview, settingSvc, defaultStorageID,
	)
	// 会话 TTL 此前没有任何调用方(upload.session_ttl 也未接线),恒为 24h。
	// SetTTL 内部对 <=0 做了保护,这里只负责把配置值传进去。
	// 低于 24h 会破坏配额归还链路,原因见 UploadConfig.SessionTTL 注释 ——
	// 不在这里直接报错(配置仍要能起),但要明确告警,否则现象是"配额莫名不回"。
	uploadSvc.SetTTL(cfg.Upload.SessionTTL)
	if cfg.Upload.SessionTTL < 24*time.Hour {
		logger.Warn("upload.session_ttl 小于 24h:会话 key 会先于孤儿会话扫描器的 cutoff(硬编码 24h)过期,导致已放弃上传既不清理分片也不返还 Init 预扣的配额",
			zap.Duration("session_ttl", cfg.Upload.SessionTTL))
	}

	// ---- 12. 构造 HTTP handlers ----
	authHandler := handler.NewAuthHandler(authSvc, cfg, settingSvc)
	// 媒体票据签发即校验读权限(消费端 /preview 仍会二次校验,双层防护)
	authHandler.SetMediaPermChecker(permChecker)
	fileHandler := handler.NewFileHandler(fileSvc)
	uploadHandler := handler.NewUploadHandler(uploadSvc)
	downloadHandler := handler.NewDownloadHandler(downloadSvc)
	operationHandler := handler.NewOperationHandler(opSvc)
	shareHandler := handler.NewShareHandler(shareSvc, downloadSvc, secLogRepo)
	favoriteHandler := handler.NewFavoriteHandler(favoriteSvc)
	recycleHandler := handler.NewRecycleHandler(recycleSvc)
	searchHandler := handler.NewSearchHandler(searchSvc)
	previewHandler := handler.NewPreviewHandler(previewSvc, thumbnailSvc, textEditorSvc)
	officeHandler := handler.NewOfficeHandler(fileNodeSvc, nodePermChecker, settingSvc, cfg.Office, redis)
	// B3 即时收权:ACL 降权/撤权与账号级吊销(禁用/改密/踢下线)都通知 office
	// 关闭该用户已建连的协作会话,不再依赖票据剩余 TTL。
	permSvc.SetOfficeRevoker(officeHandler.RecordRevocation)
	authSvc.SetOfficeRevoker(officeHandler.RecordRevocation)
	adminHandler := handler.NewAdminHandler(adminSvc, orgSyncSvc)
	authProvRepo := repository.NewAuthProviderRepository(db)
	authProvSvc := service.NewAuthProviderService(authProvRepo, masterKey)
	adminAuthHandler := handler.NewAdminAuthHandler(cfg, authProvSvc)
	secLogHandler := handler.NewSecurityLogHandler(secLogSvc)
	systemHandler := handler.NewSystemHandler(settingSvc, redis)
	// ---- 11. 引导初始管理员(替代安装向导) ----
	bootstrapAdminUser(ctx, db, authSvc, cfg.Bootstrap)
	userAppSvc := service.NewUserAppService(userAppRepo)
	userAppHandler := handler.NewUserAppHandler(userAppSvc)
	// 个人资料 / 密码自助修改:/user/profile 与 /user/password。
	// 复用 authSvc(密码哈希、失败锁定、会话吊销、安全日志都在其中)。
	userProfileHandler := handler.NewUserProfileHandler(authSvc)
	bingWallpaperHandler := handler.NewBingWallpaperHandler(redis)
	// ACL 管理handler:sc_acl_users / sc_acl_groups 的唯一外部写入口。
	// secLogRepo:授权/撤销写安全日志(acl_grant / acl_revoke)。
	aclHandler := handler.NewACLHandler(permSvc, secLogRepo)

	// 独立进程代理(地址从配置推算,默认回环)。
	// 监听地址可能是 ":8091"(仅端口)、"127.0.0.1:8091" 或 "0.0.0.0:8091",
	// 统一经 daemonBaseURL 归一化为可访问的 base URL。
	scannerAddr := ""
	if a := strings.TrimSpace(cfg.Scanner.HTTPAddr); a != "" {
		scannerAddr = daemonBaseURL(a)
	}
	statsAddr := ""
	if a := strings.TrimSpace(cfg.Stats.HTTPAddr); a != "" {
		statsAddr = daemonBaseURL(a)
	}
	indexerAddr := ""
	if a := strings.TrimSpace(cfg.Indexer.ListenAddr); a != "" {
		indexerAddr = daemonBaseURL(a)
	}
	daemonHandler := handler.NewDaemonHandler(handler.DaemonAddr{
		Scanner: scannerAddr,
		Stats:   statsAddr,
		Indexer: indexerAddr,
	})

	// 独立进程健康探测:启动立即探测一次,之后每 60s 一次,状态变化写日志;
	// 快照经 /health 的 daemons 字段暴露,便于反代/容器探活与排障。
	//
	// 只探测「配置中真正启用」的独立进程 —— 地址存在 != 该跑。
	// stats.enabled=false 时 stats 进程会按设计立刻退出;若仅凭"地址已配置"
	// 就把它纳入探测,它会呈现为 Enabled=true 却 Online=false,
	// 被主进程 /health 的关键 daemon 判定当成故障,导致主进程长期误报 503。
	// 反之,启用却连不上(进程没起/崩了)仍为 Enabled=true + Online=false → 503。
	targets := make([]monitor.Target, 0, 3)
	if cfg.Scanner.Enabled {
		targets = append(targets, monitor.Target{Name: "scanner", Addr: scannerAddr})
	}
	if cfg.Stats.Enabled {
		targets = append(targets, monitor.Target{Name: "stats", Addr: statsAddr})
	}
	if cfg.Indexer.Enabled {
		targets = append(targets, monitor.Target{Name: "indexer", Addr: indexerAddr})
	}
	daemonMonitor := monitor.New(daemonauth.Token(), targets...)
	daemonMonitor.Start(ctx)

	// ---- 13. 构造认证中间件 ----
	authMiddleware := middleware.NewAuthMiddleware(authSvc)

	// ---- 14. 构造 WebDAV handler ----
	// 注入 WebDAV 配额、blob 引用计数与任务管线依赖(handler.go 内部构造
	// DBFileSystem,无法经参数传入,通过包级默认注入,须在 NewHandler 之前调用)。
	webdav.SetDefaultQuotaManager(userRepo)
	webdav.SetDefaultBlobReferenceCounter(recycleRepo)
	// WebDAV 上传接入病毒扫描/缩略图任务管线,与 REST 上传行为对齐
	// (否则启用 ClamAV 后经 WebDAV 挂载的文件永不被扫描)。
	webdav.SetDefaultTaskDispatcher(&webdavTaskDispatcherAdapter{
		client:     taskClient,
		clamAVAddr: cfg.Preview.ClamAVAddr,
	})
	webdavAuth := webdav.NewAuthenticator(authSvc, authSvc, userRepo)

	// 创建 WebDAV 速率限制器,防 Basic Auth 暴力破解
	// 配置:1 分钟内连续失败 5 次,封禁 5 分钟,内网 IP 白名单不受限
	var webdavRateLimiter *webdav.RateLimiter
	if redis != nil {
		webdavRateLimiter = webdav.NewRateLimiter(redis.Client(), webdav.DefaultRateLimitConfig())
	}

	webdavHandler := webdav.NewHandler(webdav.Deps{
		Auth:             webdavAuth,
		NodeRepo:         nodeRepo,
		UserRepo:         userRepo,
		FileSvc:          fileSvc,
		OpSvc:            opSvc,
		PermSvc:          permSvc,
		StorageMgr:       storageMgr,
		DefaultStorageID: defaultStorageID,
		Redis:            redis,
		Config:           cfg.WebDAV,
		RateLimiter:      webdavRateLimiter,
		// 自愈式补建个人空间:账号经 create-admin CLI / 引导创建时未走 OnUserCreated,
		// 其 /home/<username> 缺失会导致 WebDAV 根 404;此处幂等补建。
		PersonalSpaceEnsurer: userSvc,
	})

	// ---- 15. 构造 asynq server + 注册 handlers ----
	taskServer := tasks.NewServer(cfg.Redis, 10)
	taskHandlers := &tasks.ServerHandlers{
		Thumbnail: taskdefs.NewThumbnailHandler(nodeRepo, storageMgr, cfg.Preview.ThumbSize),
		Transcode: taskdefs.NewTranscodeHandler(storageMgr),
	}
	// 病毒扫描(仅配置了 ClamAV 地址时启用)
	if cfg.Preview.ClamAVAddr != "" {
		virusOpts := []taskdefs.VirusScanOption{}
		// 邮件通知(配置了 SMTP 时启用)
		if cfg.Notify.EmailEnabled {
			notifyCfg := taskdefs.NotifyConfig{
				EmailEnabled: cfg.Notify.EmailEnabled,
				SMTPHost:     cfg.Notify.SMTPHost,
				SMTPPort:     cfg.Notify.SMTPPort,
				SMTPFrom:     cfg.Notify.SMTPFrom,
				SMTPUser:     cfg.Notify.SMTPUser,
				SMTPPassword: cfg.Notify.SMTPPassword,
				SMTPTLS:      cfg.Notify.SMTPTLS,
				// 465 implicit TLS:此前漏传这个字段,按 465 部署时测试邮件能发、
				// 病毒通知必失败(K14)。
				SMTPSSL:    cfg.Notify.SMTPSSL,
				SenderName: cfg.Notify.SenderName,
			}
			notifier := taskdefs.NewVirusScanEmailNotifier(
				&virusScanUserLookupAdapter{nodeRepo: nodeRepo, userRepo: userRepo},
				notifyCfg,
			)
			virusOpts = append(virusOpts, taskdefs.WithVirusScanNotifier(notifier))
			logger.Info("virus scan email notifier enabled")
		}
		// 命中病毒后软删除节点(进回收站)+写安全日志,避免幽灵节点导致神秘 404。
		virusOpts = append(virusOpts, taskdefs.WithVirusScanQuarantiner(
			&virusScanQuarantineAdapter{nodeRepo: nodeRepo}))
		// 隔离删源前做 blob 引用计数:同内容被其他节点/版本/回收站引用时保留源
		// blob,避免 hash 去重下连带破坏其他文件。
		virusOpts = append(virusOpts, taskdefs.WithVirusScanBlobRefCounter(recycleRepo))
		taskHandlers.VirusScan = taskdefs.NewVirusScanHandler(storageMgr, cfg.Preview.ClamAVAddr, virusOpts...)
		logger.Info("virus scan handler registered", zap.String("clamav", cfg.Preview.ClamAVAddr))
	}
	// OrgSync handler(仅启用组织同步时注册;构造见第 10 节,与手动触发共用)
	if orgSyncHandler != nil {
		taskHandlers.OrgSync = orgSyncHandler
	}
	// Cleanup handler(含日志类数据按保留天数清理)
	// Cleanup handler(含日志类数据按保留天数清理)。
	// 保留具类型变量:手动触发复用**同一个实例**,保证与定时任务完全同口径。
	cleanupTaskHandler := taskdefs.NewCleanupHandler(
		&cleanupShareRepoAdapter{db: db},
		&cleanupSessionRepoAdapter{db: db},
		redis, storageMgr, 100,
		taskdefs.WithSecurityLogRepo(&cleanupSecurityLogRepoAdapter{db: db}),
		taskdefs.WithShareVisitRepo(&cleanupShareVisitRepoAdapter{db: db}),
		taskdefs.WithCleanupSetting(settingSvc),
		// 孤儿上传会话清理时返还 Init 预扣的配额
		taskdefs.WithUserQuota(userRepo),
	)
	taskHandlers.Cleanup = cleanupTaskHandler
	taskMux := taskServer.SetupMux(taskHandlers)

	// 手动触发清理:复用上面这个 CleanupHandler 实例与 Redis,补上安全日志审计。
	// 延迟注入到 SystemHandler —— 后者在第 12 节就已构造,而清理依赖此时才齐备。
	maintenanceSvc := service.NewMaintenanceService(
		&manualCleanupRunnerAdapter{cleanupTaskHandler},
		&redisCleanupLockerAdapter{redis},
		secLogRepo,
		30*time.Second,
	)
	maintenanceSvc.SetUsernameResolver(permSvc.UsernameOf)
	systemHandler.SetMaintenanceService(maintenanceSvc)

	// ---- 16. 构造 asynq scheduler ----
	taskScheduler := tasks.NewScheduler(cfg.Redis)
	if err := taskScheduler.Register(cfg); err != nil {
		logger.Fatal("scheduler register failed", zap.Error(err))
	}

	// ---- 17. 创建 HTTP server ----
	httpServer := httpserver.NewServerWithLog(cfg.HTTP, cfg.Office.BaseURL, cfg.WebDAV.Prefix, cfg.Log.Level)

	// ---- 18. 注册路由 ----
	router.Register(httpServer.Engine(), &router.Deps{
		AuthHandler:          authHandler,
		FileHandler:          fileHandler,
		UploadHandler:        uploadHandler,
		DownloadHandler:      downloadHandler,
		OperationHandler:     operationHandler,
		ShareHandler:         shareHandler,
		FavoriteHandler:      favoriteHandler,
		RecycleHandler:       recycleHandler,
		SearchHandler:        searchHandler,
		PreviewHandler:       previewHandler,
		AdminHandler:         adminHandler,
		AdminAuthHandler:     adminAuthHandler,
		SecurityLogHandler:   secLogHandler,
		SystemHandler:        systemHandler,
		DaemonHandler:        daemonHandler,
		UserAppHandler:       userAppHandler,
		UserProfileHandler:   userProfileHandler,
		ACLHandler:           aclHandler,
		BingWallpaperHandler: bingWallpaperHandler,
		OfficeHandler:        officeHandler,
		AuthMiddleware:       authMiddleware,
		// 每用户限流(认证后生效):解决"NAT/反代出口下全体共享一个 IP 桶"的
		// 公平性问题(R8 性能 #6)。未配置阈值时为 nil,自动跳过。
		UserRateLimit: httpServer.UserRateLimitMiddleware(),
		DaemonHealth:  daemonMonitor.Snapshot,
		// 关键 daemon:已配置却离线时主进程 /health 返回 503。
		// indexer(搜索)、stats(配额/存储统计)、scanner(回收站/去重/一致性等运维扫描)
		// 均作为核心依赖计入;任一配置但不可达即整体降级 503。
		CriticalDaemons: []string{"scanner", "indexer", "stats"},
		WebDAVHandler:   &webdavContentLengthMiddleware{next: webdavHandler},
		WebDAVPrefix:    cfg.WebDAV.Prefix,
	})

	// ---- 19. 启动 asynq server + scheduler ----
	if err := taskServer.Start(taskMux); err != nil {
		logger.Fatal("asynq server start failed", zap.Error(err))
	}
	defer taskServer.Shutdown()
	logger.Info("asynq server started")

	if err := taskScheduler.Start(); err != nil {
		logger.Fatal("asynq scheduler start failed", zap.Error(err))
	}
	defer taskScheduler.Shutdown()
	logger.Info("asynq scheduler started")

	// ---- 20. 启动 HTTP server ----
	if cfg.TLS.CertFile != "" && cfg.TLS.KeyFile != "" {
		if err := httpServer.StartTLS(cfg.TLS.CertFile, cfg.TLS.KeyFile); err != nil {
			logger.Fatal("https server start failed", zap.Error(err))
		}
	} else {
		if err := httpServer.Start(); err != nil {
			logger.Fatal("http server start failed", zap.Error(err))
		}
	}

	logger.Info("scloud started successfully",
		zap.String("addr", cfg.HTTP.Addr),
		zap.String("webdav", cfg.WebDAV.Prefix),
	)

	// ---- 21. 等待信号 ----
	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)
	sig := <-quit
	logger.Info("received shutdown signal", zap.String("signal", sig.String()))

	// ---- 22. 优雅关闭 ----
	if err := httpServer.Shutdown(); err != nil {
		logger.Error("http server shutdown error", zap.Error(err))
	}
	logger.Info("scloud stopped")
}

// runMigrateSubcommand 处理 migrate 子命令。
//
// 用法:
//
//	scloud migrate up        — 执行未应用的迁移
//	scloud migrate down <n>  — 回滚最近 n 个迁移(n 默认 1)
//	scloud migrate version   — 显示当前迁移版本
func runMigrateSubcommand(args []string) {
	if len(args) == 0 {
		fmt.Println("用法: scloud migrate <up|down|version> [选项]")
		os.Exit(1)
	}

	subCmd := args[0]
	rest := args[1:]

	// 解析 --config 参数。
	//
	// 不能用 flag.FlagSet.Parse 直接吃 rest:flag 遇到第一个非 flag 参数就停止
	// 解析,于是 `migrate down 1 --config /opt/scloud/config.yaml` 里的 --config
	// 会被静默丢弃,configFile 保持空 → config.Load("") 回落到 ./config.yaml 或
	// 内置默认 sqlite://./db/scloud.db。后果是"回滚生产库"实际回滚了本机 SQLite
	// (或直接因找不到配置文件而退出),属于最容易造成数据事故的一类静默失败。
	//
	// 这里先把 --config/-config/--config=x 从任意位置摘出来,剩下的才是位置参数
	// (目前只有 down 的 n)。
	configFile := ""
	positional := make([]string, 0, len(rest))
	for i := 0; i < len(rest); i++ {
		a := rest[i]
		switch {
		case a == "--config" || a == "-config":
			if i+1 < len(rest) {
				configFile = rest[i+1]
				i++
			}
		case strings.HasPrefix(a, "--config="):
			configFile = strings.TrimPrefix(a, "--config=")
		case strings.HasPrefix(a, "-config="):
			configFile = strings.TrimPrefix(a, "-config=")
		default:
			positional = append(positional, a)
		}
	}

	// 初始化 logger(须在配置加载前:配置加载失败时需能输出致命日志并终止)。
	if err := logger.Init("production"); err != nil {
		fmt.Fprintf(os.Stderr, "logger init failed: %v\n", err)
		os.Exit(1)
	}
	defer logger.Sync()

	// 加载配置:读取失败必须直接终止,不能静默回退到内置默认 DSN,
	// 否则 migrate 可能连到错误的数据库(默认 sqlite://./db/scloud.db)。
	cfg, err := config.Load(configFile)
	if err != nil {
		logger.Fatal("migrate: config load failed", zap.Error(err))
	}

	// 初始化数据库
	db, err := database.NewDB(cfg.DB)
	if err != nil {
		logger.Fatal("database init failed", zap.Error(err))
	}

	switch subCmd {
	case "up":
		if err := database.Migrate(db, cfg.DB.Driver); err != nil {
			logger.Fatal("migrate up failed", zap.Error(err))
		}
		logger.Info("migrate up completed successfully")

	case "down":
		n := 1
		// 位置参数里第一个能解析成非负整数的就是回滚步数
		// (--config 已被上面摘走,不会再混进来)。
		for _, a := range positional {
			if v, err := strconv.Atoi(a); err == nil && v >= 0 {
				n = v
				break
			}
		}
		rolledBack, err := database.MigrateDown(db, cfg.DB.Driver, n)
		if err != nil {
			logger.Fatal("migrate down failed", zap.Error(err))
		}
		logger.Info("migrate down completed", zap.Int("rolled_back", rolledBack))

	case "version":
		version, err := database.MigrateVersion(db, cfg.DB.Driver)
		if err != nil {
			logger.Fatal("migrate version failed", zap.Error(err))
		}
		if version == "" {
			fmt.Println("no migrations applied")
		} else {
			fmt.Printf("current migration version: %s\n", version)
		}

	default:
		fmt.Printf("未知子命令: %s\n", subCmd)
		fmt.Println("用法: scloud migrate <up|down|version> [选项]")
		os.Exit(1)
	}
}

// ---------------------------------------------------------------------------
// create-admin 子命令 — 创建初始/额外管理员
// ---------------------------------------------------------------------------

// runCreateAdminSubcommand 实现 `scloud create-admin`。
//
// 用法:
//
//	scloud create-admin [--config path] [--username admin] [--password xxx] [--email a@b.c]
//
// 密码来源优先级:--password > SCLOUD_BOOTSTRAP_PASSWORD(bootstrap.admin_password)> 交互输入。
//
// 说明:
//   - 不调用 cfg.Validate():与 migrate 一致,建管理员只需要 DB 配置,
//     不要求 JWT/存储主密钥(注册默认关闭时这是启动前的建号通道)。
//   - 密码强度与注册接口同一策略(>= 8 位,含大写/小写/数字)。
//   - 个人空间等副作用与启动引导(bootstrapAdminUser)复用同一套 UserService。
func runCreateAdminSubcommand(args []string) {
	fs := flag.NewFlagSet("create-admin", flag.ExitOnError)
	configFile := fs.String("config", "", "配置文件路径")
	username := fs.String("username", "", "管理员用户名(缺省取 bootstrap.admin_username,默认 admin)")
	password := fs.String("password", "", "管理员密码(缺省读 SCLOUD_BOOTSTRAP_PASSWORD 或交互输入)")
	email := fs.String("email", "", "管理员邮箱(可选)")
	fs.Parse(args)

	if err := logger.Init("production"); err != nil {
		fmt.Fprintf(os.Stderr, "logger init failed: %v\n", err)
		os.Exit(1)
	}
	defer logger.Sync()

	cfg, err := config.Load(*configFile)
	if err != nil {
		logger.Fatal("create-admin: config load failed", zap.Error(err))
	}

	// 生成用户/节点 ID 依赖 Snowflake 生成器,与主进程一样先初始化。
	initSnowflakeID()

	// 用户名:--username > bootstrap.admin_username > admin
	// 规范化为小写(去空白),与运行期建号保持一致,消除大小写变体导致的个人空间错位(P0-5)。
	name := usernameutil.Normalize(*username)
	if name == "" {
		name = usernameutil.Normalize(cfg.Bootstrap.AdminUsername)
	}
	if name == "" {
		name = "admin"
	}

	// 密码:--password > SCLOUD_BOOTSTRAP_PASSWORD > 交互输入
	pw := *password
	if pw == "" {
		pw = cfg.Bootstrap.AdminPassword
	}
	if pw == "" {
		fmt.Print("请输入管理员密码: ")
		line, readErr := bufio.NewReader(os.Stdin).ReadString('\n')
		if readErr != nil {
			logger.Fatal("create-admin: 读取密码失败", zap.Error(readErr))
		}
		pw = strings.TrimRight(line, "\r\n")
	}
	if !service.ValidatePasswordStrength(pw) {
		logger.Fatal("create-admin: 密码强度不足,需至少 8 位且包含大写字母、小写字母和数字")
	}

	mail := strings.TrimSpace(*email)
	if mail == "" {
		mail = cfg.Bootstrap.AdminEmail
	}

	db, err := database.NewDB(cfg.DB)
	if err != nil {
		logger.Fatal("create-admin: database init failed", zap.Error(err))
	}

	// 依赖构造与主进程同构,但不连 Redis:本路径只写用户与个人空间节点,不建立会话。
	defaultStorageID := ""
	if len(cfg.Storage) > 0 {
		defaultStorageID = cfg.Storage[0].ID // 与主进程一致:第一个后端为默认
	}
	userRepo := repository.NewUserRepository(db)
	nodeRepo := repository.NewNodeRepo(db)
	aclRepo := repository.NewACLRepo(db)
	settingSvc := service.NewSettingService(&settingRepoImpl{db: db}, nil, cfg)
	userSvc := service.NewUserService(nodeRepo, aclRepo, defaultStorageID, settingSvc)
	authSvc := service.NewAuthService(cfg, userRepo,
		repository.NewGroupRepository(db),
		repository.NewSessionRepository(db),
		repository.NewAppPasswordRepository(db),
		repository.NewExternalIdentityRepository(db),
		repository.NewSecurityLogRepository(db),
		nil, // redis:create-admin 不建立会话,无需连接
		userSvc)

	admin, err := authSvc.CreateAdmin(context.Background(), name, pw, mail)
	if err != nil {
		logger.Fatal("create-admin: 创建管理员失败(用户名可能已被占用)",
			zap.String("username", name), zap.Error(err))
	}

	fmt.Printf("管理员创建成功: %s (id=%d)\n", admin.Username, admin.ID)
	logger.Info("create-admin: admin user created",
		zap.String("username", admin.Username), zap.Int64("user_id", admin.ID))
}
