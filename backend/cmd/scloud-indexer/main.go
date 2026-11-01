// Package main 是 SCloud 独立索引服务入口。
package main

import (
	"context"
	"flag"
	"fmt"
	"net/url"
	"os"
	"os/signal"
	"syscall"
	"time"

	"scloud/internal/cache"
	"scloud/internal/config"
	"scloud/internal/database"
	"scloud/internal/indexer"
	"scloud/internal/pkg/logger"
	"scloud/internal/repository"

	"go.uber.org/zap"
)

// redactDSN 返回脱敏后的 DSN:把 userinfo 中的口令替换为 ***。
// 日志文件常被收集/备份,索引库地址可能形如
// "postgres://user:pass@host/db",直接落日志等于把凭据写进日志。
func redactDSN(dsn string) string {
	u, err := url.Parse(dsn)
	if err != nil || u.User == nil {
		return dsn
	}
	if _, hasPassword := u.User.Password(); !hasPassword {
		return dsn
	}
	redacted := *u
	redacted.User = url.UserPassword(u.User.Username(), "***")
	return redacted.String()
}

func main() {
	configPath := flag.String("config", "", "配置文件路径")
	flag.Parse()

	cfg, err := config.Load(*configPath)
	if err != nil {
		logger.Fatal("config load failed", zap.Error(err))
	}
	if cfg.DB.DSN == "" {
		logger.Fatal("database DSN is empty, cannot start indexer")
	}

	logMode := "production"
	if cfg.Log.Format == "console" {
		logMode = "development"
	}
	_ = logger.Init(logMode)
	defer logger.Sync()

	if !cfg.Indexer.Enabled {
		logger.Info("indexer disabled, exiting")
		return
	}

	// 与主进程一致的配置校验(必填项/枚举/间隔格式),避免以错误配置运行。
	if err := cfg.Validate(); err != nil {
		logger.Fatal("config validation failed", zap.Error(err))
	}

	logger.Info("scloud-indexer starting",
		zap.String("driver", cfg.Indexer.Driver),
		zap.String("dsn", redactDSN(cfg.Indexer.DSN)))

	// 初始化数据库
	db, err := database.NewDB(cfg.DB)
	if err != nil {
		logger.Fatal("database init failed", zap.Error(err))
	}

	// 数据库自检:必须已由主进程完成迁移,否则明确提示并终止。
	if err := database.VerifyMigrations(db); err != nil {
		logger.Fatal("database not ready, 请先启动主进程(scloud)完成数据库迁移", zap.Error(err))
	}

	// 初始化 Redis
	redis, err := cache.NewRedis(cfg.Redis)
	if err != nil {
		logger.Fatal("redis init failed", zap.Error(err))
	}
	defer redis.Close()

	// 从 DB KV 表覆盖 config.yaml 中的业务配置(热更)
	sr := repository.NewSettingsReader(db)
	ctx := context.Background()
	syncInterval := sr.GetString(ctx, "INDEXER_SYNC_INTERVAL", cfg.Indexer.SyncInterval)
	batchSize := sr.GetInt(ctx, "INDEXER_BATCH_SIZE", cfg.Indexer.BatchSize)

	logger.Info("indexer config loaded from DB",
		zap.String("sync_interval", syncInterval),
		zap.Int("batch_size", batchSize))

	// 构造 repo
	nodeRepo := repository.NewNodeRepo(db)

	// 构造索引引擎。
	// 仅支持 meilisearch;配置声称的 elasticsearch 尚未实现,必须显式报错,
	// 不能静默降级为 meilisearch(否则会连错索引库且难以察觉)。
	engine, engErr := newIndexEngine(cfg.Indexer)
	if engErr != nil {
		logger.Error("indexer engine init failed", zap.Error(engErr))
		return
	}

	mgr := indexer.NewIndexerManager(engine, nodeRepo, redis, batchSize)
	mgr.SetDB(db) // 注入 DB 供热更读取

	// 启动前声明索引设置(可过滤属性)。Meilisearch 默认拒绝对未声明的属性
	// 过滤,不声明的话权限/类型/大小过滤在运行期全部失败。失败即退出:
	// 索引服务没有任何价值以"过滤永远报错"的状态运行。
	if se, ok := engine.(indexer.SettingsEnsurer); ok {
		ensureCtx, ensureCancel := context.WithTimeout(context.Background(), 30*time.Second)
		if err := se.EnsureSettings(ensureCtx); err != nil {
			ensureCancel()
			logger.Fatal("indexer ensure index settings failed", zap.Error(err))
		}
		ensureCancel()
	}

	// 设置初始间隔
	if d, pErr := time.ParseDuration(syncInterval); pErr == nil {
		mgr.SetInterval(d)
	}

	ctx2, cancel := context.WithCancel(context.Background())
	defer cancel()

	// 启动同步循环
	go mgr.StartSyncLoop(ctx2, syncInterval, cfg.Indexer.FullReindexOnStart)

	// 启动搜索 HTTP 服务。错误经 channel 回传主 goroutine 处理,
	// 避免在子 goroutine 内调用 logger.Fatal 跳过 defer(redis 关闭 / 日志 flush)。
	// 注入 FullReindex:使 POST /trigger(主进程 /admin/indexer/reindex)可用。
	httpErrCh := make(chan error, 1)
	go func() {
		httpErrCh <- indexer.StartHTTPServer(
			cfg.Indexer.ListenAddr,
			indexer.NewSearchHandler(engine).WithReindex(mgr.FullReindex),
		)
	}()

	logger.Info("scloud-indexer started", zap.String("listen", cfg.Indexer.ListenAddr))

	// 优雅关闭:等待终止信号,或 HTTP 服务异常退出。
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	select {
	case sig := <-sigCh:
		logger.Info("shutdown signal received", zap.String("signal", sig.String()))
	case err := <-httpErrCh:
		logger.Error("indexer HTTP server stopped unexpectedly", zap.Error(err))
	}

	// 取消同步循环并等待其退出。
	cancel()
	time.Sleep(500 * time.Millisecond) // 等待 goroutine 退出

	logger.Info("scloud-indexer stopped")
}

// newIndexEngine 根据配置构造索引引擎。
// 目前仅实现 meilisearch;其他 driver 返回明确错误,避免静默降级为 meilisearch。
func newIndexEngine(cfg config.IndexerConfig) (indexer.IndexEngine, error) {
	switch cfg.Driver {
	case "", "meilisearch":
		return indexer.NewMeilisearchEngine(cfg.DSN, cfg.APIKey, cfg.IndexName), nil
	default:
		return nil, fmt.Errorf("indexer: unsupported driver %q (only \"meilisearch\" is supported)", cfg.Driver)
	}
}
