package tasks

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/hibiken/asynq"
	"go.uber.org/zap"

	"scloud/internal/cache"
	"scloud/internal/models"
	"scloud/internal/pkg/logger"
	"scloud/internal/storage"
)

// =============================================================================
// 常量与负载
// =============================================================================

// CleanupTaskType 定时清理任务的 asynq 任务类型。
const CleanupTaskType = "cleanup:run"

// CleanupPayload 清理任务的 JSON 负载(当前为空,清理范围由代码固定)。
//
// 回收站过期与版本清理已迁移至独立扫描器 scloud-scanner(见 docs/operations/daemons.md)。
// 本任务只做以下轻量清理:
//   - 过期分享(sc_shares.expire_at < now → 删除)
//   - 孤儿临时分片(uploadId 超 24h 未 complete → 清理存储 + Redis)
//   - 过期会话(sc_sessions.expires_at < now → 删除)
//   - 安全日志(sc_security_logs,按保留天数,默认 90 天)
//   - 分享访问记录(sc_share_visits,按保留天数,默认 90 天)
type CleanupPayload struct{}

// =============================================================================
// 依赖接口(局部接口,跨模块只走接口)
// =============================================================================

// cleanupShareRepo 定义清理任务所需的分享仓储接口。
// 包含 repository.ShareRepository 的子集 + FindExpired 扩展方法。
type cleanupShareRepo interface {
	FindExpired(ctx context.Context, before time.Time, limit int) ([]*models.Share, error)
	Delete(ctx context.Context, id int64) error
}

// cleanupSessionRepo 定义清理任务所需的会话仓储接口。
// 包含 repository.SessionRepository 的子集 + FindExpired 扩展方法。
type cleanupSessionRepo interface {
	FindExpired(ctx context.Context, before time.Time, limit int) ([]*models.Session, error)
	Delete(ctx context.Context, id string) error
}

// cleanupLogRepo 定义日志类数据表的批量清理接口。
// 按时间保留:删除早于 before 的记录,单次最多删除 limit 条,返回实际删除条数。
// 实现方(见 cmd/scloud/main.go 适配器)使用 "ID IN (SELECT ... LIMIT ?)" 子查询,
// 兼容 PostgreSQL 与 SQLite。
type cleanupLogRepo interface {
	DeleteOlderThan(ctx context.Context, before time.Time, limit int) (int, error)
}

// cleanupSettingReader 读取清理保留策略所需的最小设置接口(实现为 service.SettingService)。
type cleanupSettingReader interface {
	GetInt(key string, def int64) int64
}

// cleanupUserQuota 提供放弃/超时上传会话的预扣配额返还(实现为 user_repo)。
// 分片上传 Init 时原子预扣了配额,放弃/超时的会话若不返还,
// 用户已用配额将持续虚高直至无法上传。
type cleanupUserQuota interface {
	IncrementUsedBytes(ctx context.Context, userID int64, delta int64) error
}

// 日志类数据默认保留天数(可通过系统设置覆盖)。
const (
	defaultSecurityLogRetentionDays int64 = 90
	defaultShareVisitRetentionDays  int64 = 90
)

// 日志类数据保留天数对应的系统设置键(sc_settings KV)。
const (
	settingSecurityLogRetentionDays = "SECURITY_LOG_RETENTION_DAYS"
	settingShareVisitRetentionDays  = "SHARE_VISIT_RETENTION_DAYS"
)

// logCleanBatch 日志类表(安全日志 / 分享访问记录)的单批删除条数。
//
// 与 h.batch(分享 / 会话,默认 100)分开的理由:那两类是"先 Find 出实体再逐条处理"
// (要删存储、要返还配额),批大了内存与单次事务都不可控;日志类是一条
// 纯 DELETE,行的体积小、无后续处理,批 100 意味着清理 100 万行要跑一万轮
// RTT —— 首次接上保留策略时(存量可能已堆积数千万行)会明显拖长任务,
// 甚至逼近 asynq 的 cleanupTaskTimeout(1h)。1000 是"单条 DELETE 仍轻量"
// 与"轮次可控"之间的折中。
const logCleanBatch = 1000

// 上传会话结构统一使用 cache.UploadSession(与写入方 upload_service 共用
// 同一结构与 JSON tag,消除字段不匹配导致的会话解析失效)。

// =============================================================================
// Handler
// =============================================================================

// CleanupHandler 定时清理任务处理器。
//
// 处理五个子任务,每个独立执行,互不影响:
//  1. cleanExpiredShares       — 删除过期分享
//  2. cleanOrphanUploads       — 清理孤儿临时分片
//  3. cleanExpiredSessions     — 删除过期会话
//  4. cleanExpiredSecurityLogs — 按保留天数清理安全日志(sc_security_logs)
//  5. cleanExpiredShareVisits  — 按保留天数清理分享访问记录(sc_share_visits)
//
// 子任务失败时记录日志并继续执行其余子任务;最终若有任意子任务失败,
// 返回合并 error 触发 asynq 重试(幂等性保证重试安全)。
type CleanupHandler struct {
	shareRepo       cleanupShareRepo
	sessionRepo     cleanupSessionRepo
	securityLogRepo cleanupLogRepo   // 可选:未注入时跳过安全日志清理
	shareVisitRepo  cleanupLogRepo   // 可选:未注入时跳过分享访问清理
	userQuota       cleanupUserQuota // 可选:未注入时不返还孤儿会话的预扣配额
	redis           *cache.Redis
	storageMgr      storage.Manager
	setting         cleanupSettingReader // 可选:读取保留天数设置
	batch           int                  // 每批扫描条数
}

// CleanupOption 可选依赖注入函数。
type CleanupOption func(*CleanupHandler)

// WithSecurityLogRepo 注入安全日志清理仓储(sc_security_logs)。
func WithSecurityLogRepo(r cleanupLogRepo) CleanupOption {
	return func(h *CleanupHandler) { h.securityLogRepo = r }
}

// WithShareVisitRepo 注入分享访问记录清理仓储(sc_share_visits)。
func WithShareVisitRepo(r cleanupLogRepo) CleanupOption {
	return func(h *CleanupHandler) { h.shareVisitRepo = r }
}

// WithUserQuota 注入用户配额仓储,用于返还放弃/超时上传会话的预扣配额。
func WithUserQuota(r cleanupUserQuota) CleanupOption {
	return func(h *CleanupHandler) { h.userQuota = r }
}

// WithCleanupSetting 注入系统设置读取(通常传入 service.SettingService),
// 用于读取日志类数据的保留天数(如 SECURITY_LOG_RETENTION_DAYS)。
func WithCleanupSetting(s cleanupSettingReader) CleanupOption {
	return func(h *CleanupHandler) { h.setting = s }
}

// NewCleanupHandler 创建清理任务处理器。
//
// 参数:
//   - shareRepo:   分享仓储
//   - sessionRepo: 会话仓储
//   - redis:       Redis 客户端(扫描孤儿分片上传会话)
//   - storageMgr:  存储管理器(清理临时分片)
//   - batch:       每批扫描条数(<=0 时取默认 100)
//   - opts:        可选依赖(日志清理仓储 / 保留策略设置)
func NewCleanupHandler(
	shareRepo cleanupShareRepo,
	sessionRepo cleanupSessionRepo,
	redis *cache.Redis,
	storageMgr storage.Manager,
	batch int,
	opts ...CleanupOption,
) *CleanupHandler {
	if batch <= 0 {
		batch = 100
	}
	h := &CleanupHandler{
		shareRepo:   shareRepo,
		sessionRepo: sessionRepo,
		redis:       redis,
		storageMgr:  storageMgr,
		batch:       batch,
	}
	for _, opt := range opts {
		opt(h)
	}
	return h
}

// CleanupSubTaskError 单个子任务的失败信息。
// 子任务之间互不阻塞,所以失败是"收集"而不是"中断"。
type CleanupSubTaskError struct {
	Name string // 子任务名(shares / orphans / sessions / security_logs / share_visits)
	Err  error
}

func (e CleanupSubTaskError) Error() string { return e.Name + ": " + e.Err.Error() }

// CleanupResult 一次清理运行的结果。
//
// 定时路径(asynq)与手动路径(管理端点)共用:前者只看 error 决定是否重试,
// 后者还要把"删了多少"回报给操作者 —— 之前清理只能靠翻日志才知道有没有干活。
type CleanupResult struct {
	Shares       int
	Orphans      int
	Sessions     int
	SecurityLogs int
	ShareVisits  int
	Failed       []CleanupSubTaskError // 失败的子任务(空表示全部成功)
	Interrupted  bool                  // ctx 被取消/到期:结果是**部分完成**
}

// ProcessTask 实现 asynq.Handler 接口,处理定时清理任务。
func (h *CleanupHandler) ProcessTask(ctx context.Context, t *asynq.Task) error {
	// cleanup 任务 payload 可为空,无需严格反序列化。
	if len(t.Payload()) > 0 {
		var p CleanupPayload
		if err := json.Unmarshal(t.Payload(), &p); err != nil {
			// payload 格式错误不影响清理逻辑,继续执行。
			logger.Warn("cleanup: failed to parse payload, continuing", zap.Error(err))
		}
	}

	res := h.RunCleanup(ctx, time.Now())
	logger.L().Info("cleanup: finished",
		zap.Int("shares", res.Shares),
		zap.Int("orphans", res.Orphans),
		zap.Int("sessions", res.Sessions),
		zap.Int("security_logs", res.SecurityLogs),
		zap.Int("share_visits", res.ShareVisits),
		zap.Bool("interrupted", res.Interrupted),
		zap.Int("failed", len(res.Failed)),
	)

	// 有子任务失败则返回合并 error,触发 asynq 重试(幂等)。
	// Interrupted 不算失败:定时路径下次会接着清理,手动路径对操作者明确标注,
	// 都不该触发"已经尽力了但被判失败"的重试风暴。
	if len(res.Failed) > 0 {
		errs := make([]error, 0, len(res.Failed))
		for _, f := range res.Failed {
			errs = append(errs, f)
		}
		return fmt.Errorf("cleanup: %d sub-task(s) failed: %w", len(errs), errors.Join(errs...))
	}
	return nil
}

// RunCleanup 执行一次完整清理并返回结果(不吞掉计数)。
//
// 五个子任务各自独立:失败只记录、不中断其余子任务 —— 它们动的是互不相干的数据域
// (分享 / 临时分片 / 会话 / 安全日志 / 分享访问),一条失败不该让整轮清理白干。
//
// ctx 到期时立即收手并返回部分结果:清理是幂等的,下次继续即可(比超时后被
// 粗暴杀死、操作者还以为"清理成功"要好)。
func (h *CleanupHandler) RunCleanup(ctx context.Context, now time.Time) CleanupResult {
	log := logger.L().With(zap.Time("run_at", now))
	log.Info("cleanup: started")

	var res CleanupResult
	record := func(name string, count int, err error) {
		if err != nil {
			log.Error("cleanup: sub-task failed", zap.String("task", name), zap.Error(err))
			res.Failed = append(res.Failed, CleanupSubTaskError{Name: name, Err: err})
			return
		}
		log.Info("cleanup: sub-task done", zap.String("task", name), zap.Int("count", count))
	}

	// 1. 清理过期分享。
	shareCount, shareErr := h.cleanExpiredShares(ctx, now)
	res.Shares = shareCount
	record("shares", shareCount, shareErr)

	// 2. 清理孤儿临时分片。
	orphanCount, orphanErr := h.cleanOrphanUploads(ctx, now)
	res.Orphans = orphanCount
	record("orphans", orphanCount, orphanErr)

	// 3. 清理过期会话。
	sessionCount, sessionErr := h.cleanExpiredSessions(ctx, now)
	res.Sessions = sessionCount
	record("sessions", sessionCount, sessionErr)

	// 4. 按保留天数清理安全日志。
	secLogCount, secLogErr := h.cleanExpiredSecurityLogs(ctx, now)
	res.SecurityLogs = secLogCount
	record("security_logs", secLogCount, secLogErr)

	// 5. 按保留天数清理分享访问记录。
	visitCount, visitErr := h.cleanExpiredShareVisits(ctx, now)
	res.ShareVisits = visitCount
	record("share_visits", visitCount, visitErr)

	res.Interrupted = ctx.Err() != nil
	if res.Interrupted {
		log.Warn("cleanup: interrupted by context, result is partial", zap.Error(ctx.Err()))
	}
	return res
}

// =============================================================================
// 子任务:过期分享清理
// =============================================================================

// cleanExpiredShares 查找并删除过期分享。
//
// 批量循环清理:每轮取 batch 条,直到取空(返回 < batch 条)。
// 单条删除失败时记录日志并跳过;若本轮存在删除失败,立即终止循环
// (失败的记录下轮仍会被 FindExpired 返回,继续循环会死循环)。
func (h *CleanupHandler) cleanExpiredShares(ctx context.Context, now time.Time) (int, error) {
	count := 0
	for {
		shares, err := h.shareRepo.FindExpired(ctx, now, h.batch)
		if err != nil {
			return count, fmt.Errorf("find expired shares: %w", err)
		}
		if len(shares) == 0 {
			break
		}

		failed := false
		for _, s := range shares {
			if err := h.shareRepo.Delete(ctx, s.ID); err != nil {
				logger.Warn("cleanup: delete share failed",
					zap.Int64("share_id", s.ID),
					zap.Error(err))
				failed = true
				continue
			}
			count++
		}

		if len(shares) < h.batch || failed {
			break
		}
	}
	return count, nil
}

// =============================================================================
// 子任务:孤儿临时分片清理
// =============================================================================

// orphanThreshold 是分片上传会话的孤儿判定阈值。
const orphanThreshold = 24 * time.Hour

// cleanOrphanUploads 扫描 Redis 中超 24h 未 complete 的分片上传会话,
// 清理存储临时分片 + 删除 Redis 记录。
//
// 流程:
//  1. SCAN 匹配 scloud:upload:* 的 key。
//  2. Pipeline/MGET 批量读取上传会话 JSON,检查 created_at 是否超 24h。
//  3. 调用 storage.AbortMultipart 清理存储临时分片。
//  4. 删除 Redis key。
//
// 性能:SCAN 收集 key 后用 MGET 分批读取,替代逐条 GET 的 N 次往返。
// 幂等:已删除的 key 不会再次匹配;AbortMultipart 可重复调用。
func (h *CleanupHandler) cleanOrphanUploads(ctx context.Context, now time.Time) (int, error) {
	client := h.redis.Client()
	pattern := cache.KeyUpload + ":*"

	// 1. SCAN 收集所有匹配的 key。
	var keys []string
	iter := client.Scan(ctx, 0, pattern, int64(h.batch*10)).Iterator()
	for iter.Next(ctx) {
		keys = append(keys, iter.Val())
	}
	if err := iter.Err(); err != nil {
		return 0, fmt.Errorf("scan upload keys: %w", err)
	}

	// 2. MGET 分批读取会话数据(每批 500 条)。
	const mgetBatch = 500
	count := 0
	for start := 0; start < len(keys); start += mgetBatch {
		end := start + mgetBatch
		if end > len(keys) {
			end = len(keys)
		}
		batch := keys[start:end]

		vals, err := client.MGet(ctx, batch...).Result()
		if err != nil {
			logger.Warn("cleanup: mget upload sessions failed, skipping batch",
				zap.Int("batch_size", len(batch)), zap.Error(err))
			continue
		}

		for i, val := range vals {
			key := batch[i]
			uploadID := extractUploadID(key)
			if uploadID == "" {
				continue
			}

			sessionData, ok := val.(string)
			if !ok || sessionData == "" {
				continue // key 不存在(nil)或非字符串:已被删除/异常,跳过
			}

			// 解析会话信息(统一结构 cache.UploadSession)。
			// 解析失败必须跳过:无法确认会话超时时间,贸然清理会杀死进行中的上传。
			var session cache.UploadSession
			if err := json.Unmarshal([]byte(sessionData), &session); err != nil {
				logger.Warn("cleanup: unmarshal upload session failed, skipping",
					zap.String("key", key), zap.Error(err))
				continue
			}

			// 检查会话是否超时(CreatedAt 为 Unix 秒)。
			if session.CreatedAt > 0 && now.Unix()-session.CreatedAt < int64(orphanThreshold/time.Second) {
				continue // 未超时,跳过
			}

			// 清理存储临时分片(真实路径:.uploads/pending/<uploadID>)。
			if session.StorageID != "" {
				store, err := h.storageMgr.Get(session.StorageID)
				if err == nil {
					tempPath := cache.UploadPendingPath(uploadID)
					_ = store.AbortMultipart(ctx, uploadID, tempPath)
				}
			}

			// 删除 Redis 记录,且仅当本次真正删掉了 key 才返还配额。
			// Del 在 key 已不存在时返回 (0, nil):与 scanner/orphan_scanner 并发清理
			// 同一会话时,对方已完成返还,再返还一次会造成配额双倍回退(used_bytes 变负)。
			deletedKeys, err := client.Del(ctx, key).Result()
			if err != nil {
				logger.Warn("cleanup: delete orphan upload key failed",
					zap.String("key", key), zap.Error(err))
				continue
			}
			if deletedKeys == 0 {
				continue // 已被其它清理器删除并返还配额
			}
			count++

			// 返还 Init 时原子预扣的配额。
			if h.userQuota != nil && session.UserID > 0 && session.Size > 0 {
				if err := h.userQuota.IncrementUsedBytes(ctx, session.UserID, -session.Size); err != nil {
					logger.Warn("cleanup: refund quota for orphan upload failed",
						zap.String("upload_id", uploadID),
						zap.Int64("user_id", session.UserID),
						zap.Int64("size", session.Size), zap.Error(err))
				}
			}
		}
	}

	return count, nil
}

// =============================================================================
// 子任务:过期会话清理
// =============================================================================

// cleanExpiredSessions 查找并删除过期会话。
//
// 批量循环清理:每轮取 batch 条,直到取空(返回 < batch 条)。
// 单条删除失败时记录日志并跳过;若本轮存在删除失败,立即终止循环
// (失败的记录下轮仍会被 FindExpired 返回,继续循环会死循环)。
// sessionIDFingerprint 返回会话 ID(即 refresh token 本体)的短指纹,用于日志脱敏。
// sc_sessions.id 就是 refresh token,明文入日志等于把会话交给能读日志的人。
func sessionIDFingerprint(id string) string {
	sum := sha256.Sum256([]byte(id))
	return hex.EncodeToString(sum[:])[:12]
}

func (h *CleanupHandler) cleanExpiredSessions(ctx context.Context, now time.Time) (int, error) {
	count := 0
	for {
		sessions, err := h.sessionRepo.FindExpired(ctx, now, h.batch)
		if err != nil {
			return count, fmt.Errorf("find expired sessions: %w", err)
		}
		if len(sessions) == 0 {
			break
		}

		failed := false
		for _, s := range sessions {
			if err := h.sessionRepo.Delete(ctx, s.ID); err != nil {
				logger.Warn("cleanup: delete session failed",
					zap.String("session_id_fingerprint", sessionIDFingerprint(s.ID)),
					zap.Error(err))
				failed = true
				continue
			}
			count++
		}

		if len(sessions) < h.batch || failed {
			break
		}
	}
	return count, nil
}

// =============================================================================
// 子任务:日志类数据保留清理
// =============================================================================

// cleanExpiredSecurityLogs 按保留天数删除 sc_security_logs 中的历史记录。
// 保留天数取自系统设置 SECURITY_LOG_RETENTION_DAYS(缺省 90 天)。
// 未注入 securityLogRepo 时跳过(返回 0,nil)。
func (h *CleanupHandler) cleanExpiredSecurityLogs(ctx context.Context, now time.Time) (int, error) {
	if h.securityLogRepo == nil {
		return 0, nil
	}
	days := h.retentionDays(settingSecurityLogRetentionDays, defaultSecurityLogRetentionDays)
	before := now.AddDate(0, 0, -int(days))
	return h.cleanByCutoff(ctx, h.securityLogRepo, before, logCleanBatch)
}

// cleanExpiredShareVisits 按保留天数删除 sc_share_visits 中的历史记录。
// 保留天数取自系统设置 SHARE_VISIT_RETENTION_DAYS(缺省 90 天)。
// 未注入 shareVisitRepo 时跳过(返回 0,nil)。
func (h *CleanupHandler) cleanExpiredShareVisits(ctx context.Context, now time.Time) (int, error) {
	if h.shareVisitRepo == nil {
		return 0, nil
	}
	days := h.retentionDays(settingShareVisitRetentionDays, defaultShareVisitRetentionDays)
	before := now.AddDate(0, 0, -int(days))
	return h.cleanByCutoff(ctx, h.shareVisitRepo, before, logCleanBatch)
}

// cleanByCutoff 批量循环删除早于 cutoff 的记录:
// 每轮删除 batch 条,直到本轮删除数 < batch(取空)。
// 若单轮删除数达到 batch,说明可能仍有剩余,继续下一轮。
//
// 每轮开始前先检查 ctx:任务被取消(进程退出 / asynq 超时)时立即收手,
// 已删除的部分不回滚 —— 下一轮从上一次的位置继续即可(删除是幂等的),
// 好过让一个已经注定失败的任务继续空转到超时。
func (h *CleanupHandler) cleanByCutoff(ctx context.Context, repo cleanupLogRepo, cutoff time.Time, batch int) (int, error) {
	if batch <= 0 {
		batch = h.batch
	}
	count := 0
	for {
		if err := ctx.Err(); err != nil {
			return count, fmt.Errorf("cleanup: interrupted after %d row(s): %w", count, err)
		}
		n, err := repo.DeleteOlderThan(ctx, cutoff, batch)
		if err != nil {
			return count, err
		}
		count += n
		if n < batch {
			break
		}
	}
	return count, nil
}

// retentionDays 读取保留天数设置,非法值(<=0)回退默认。
func (h *CleanupHandler) retentionDays(key string, def int64) int64 {
	if h.setting == nil {
		return def
	}
	if d := h.setting.GetInt(key, def); d > 0 {
		return d
	}
	return def
}

// =============================================================================
// 辅助函数
// =============================================================================

// extractUploadID 从 Redis key 中提取 uploadID。
// key 格式:scloud:upload:<uploadID> → uploadID
// 无法解析时返回空字符串。
func extractUploadID(key string) string {
	parts := strings.SplitN(key, ":", 3)
	if len(parts) < 3 {
		return ""
	}
	return parts[2]
}
