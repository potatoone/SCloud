// Package main 是 SCloud 独立扫描器入口。
package main

import (
	"context"
	"encoding/json"
	"flag"
	"os"
	"os/signal"
	"syscall"

	"scloud/internal/cache"
	"scloud/internal/config"
	"scloud/internal/database"
	"scloud/internal/pkg/logger"
	"scloud/internal/repository"
	"scloud/internal/scanner"
	"scloud/internal/storage"
	// 注册存储驱动工厂(local/s3/webdav);缺失时 storage.Register 会报 unknown driver
	_ "scloud/internal/storage/drivers"

	"go.uber.org/zap"
)

func main() {
	configPath := flag.String("config", "", "配置文件路径")
	flag.Parse()

	// 1. 加载配置
	cfg, err := config.Load(*configPath)
	if err != nil {
		logger.Fatal("config load failed", zap.Error(err))
	}
	if cfg.DB.DSN == "" {
		logger.Fatal("database DSN is empty, cannot start scanner")
	}

	// 2. 初始化 logger
	logMode := "production"
	if cfg.Log.Format == "console" {
		logMode = "development"
	}
	_ = logger.Init(logMode)
	defer logger.Sync()

	if !cfg.Scanner.Enabled {
		logger.Info("scanner disabled, exiting")
		return
	}

	// 与主进程一致的配置校验(必填项/枚举/间隔格式),避免以错误配置运行。
	if err := cfg.Validate(); err != nil {
		logger.Fatal("config validation failed", zap.Error(err))
	}

	logger.Info("scloud-scanner starting")

	// 3. 初始化数据库
	db, err := database.NewDB(cfg.DB)
	if err != nil {
		logger.Fatal("database init failed", zap.Error(err))
	}

	// 数据库自检:必须已由主进程完成迁移,否则明确提示并终止。
	if err := database.VerifyMigrations(db); err != nil {
		logger.Fatal("database not ready, 请先启动主进程(scloud)完成数据库迁移", zap.Error(err))
	}

	// 4. 初始化 Redis
	redis, err := cache.NewRedis(cfg.Redis)
	if err != nil {
		logger.Fatal("redis init failed", zap.Error(err))
	}
	defer redis.Close()

	// 5. 从 DB KV 表覆盖 config.yaml 中的业务配置(热更)
	sr := repository.NewSettingsReader(db)
	ctx := context.Background()
	interval := sr.GetString(ctx, "SCANNER_INTERVAL", cfg.Scanner.Interval)
	recycleExpireDays := sr.GetInt(ctx, "SCANNER_RECYCLE_EXPIRE_DAYS", cfg.Scanner.RecycleExpireDays)
	versionMaxPerNode := sr.GetInt(ctx, "SCANNER_VERSION_MAX_PER_NODE", cfg.Scanner.VersionMaxPerNode)
	versionTTLHours := sr.GetInt(ctx, "SCANNER_VERSION_TTL_HOURS", cfg.Scanner.VersionTTLHours)
	batchSize := sr.GetInt(ctx, "SCANNER_BATCH_SIZE", cfg.Scanner.BatchSize)
	dryRun := sr.GetBool(ctx, "SCANNER_DRY_RUN", cfg.Scanner.DryRun)
	quarantineRetentionDays := sr.GetInt(ctx, "SCANNER_QUARANTINE_RETENTION_DAYS", cfg.Scanner.QuarantineRetentionDays)

	logger.Info("scanner config loaded from DB",
		zap.String("interval", interval),
		zap.Int("recycle_expire_days", recycleExpireDays),
		zap.Int("version_max_per_node", versionMaxPerNode),
		zap.Int("version_ttl_hours", versionTTLHours),
		zap.Int("batch_size", batchSize),
		zap.Int("quarantine_retention_days", quarantineRetentionDays),
		zap.Bool("dry_run", dryRun))

	// 6. 初始化存储 manager
	masterKey := os.Getenv("SCLOUD_STORAGE_MASTER_KEY")
	storageMgr := storage.NewManager(masterKey)
	for i, b := range cfg.Storage {
		cfgJSON, _ := json.Marshal(b.Config)
		// 注册失败必须终止:扫描器依赖存储清理 blob,后端缺失会静默漏扫/漏删。
		if err := storageMgr.Register(ctx, storage.BackendConfig{
			ID: b.ID, Name: b.Name, Driver: b.Driver,
			Config: cfgJSON, MountPath: config.MountPathForID(b.ID), Default: i == 0,
		}); err != nil {
			logger.Fatal("scanner: storage register backend failed",
				zap.String("id", b.ID), zap.Error(err))
		}
	}

	// 7. 构造 repo
	recycleRepo := repository.NewRecycleRepo(db)
	nodeRepo := repository.NewNodeRepo(db)
	versionRepo := repository.NewVersionRepo(db)
	userRepo := repository.NewUserRepository(db)
	favoriteRepo := repository.NewFavoriteRepo(db)
	shareRepo := repository.NewShareRepo(db)

	// 8. 构造扫描器(使用 DB 覆盖后的配置)
	mgr := scanner.NewScanManager(redis, interval)
	mgr.SetDB(db) // 注入 DB 供热更读取
	mgr.Register(scanner.NewRecycleScanner(
		db, recycleRepo, nodeRepo, versionRepo, userRepo, storageMgr,
		batchSize, recycleExpireDays, dryRun,
	))
	mgr.Register(scanner.NewVersionScanner(
		versionRepo, nodeRepo, storageMgr,
		versionMaxPerNode, versionTTLHours, dryRun,
	))
	mgr.Register(scanner.NewOrphanScanner(
		storageMgr, redis, batchSize, dryRun,
		// 孤儿上传会话清理时返还 Init 预扣的配额(user_repo 实现 quotaRefunder)
		userRepo,
	))
	mgr.Register(scanner.NewConsistencyScanner(
		db, nodeRepo, favoriteRepo, shareRepo, versionRepo, userRepo, storageMgr,
		batchSize, dryRun,
	))
	// BlobGC 的后端清单必须来自 config.yaml(与 storage.Manager 同一来源),
	// 不能读 sc_storage_backends —— 那张表运行时通常是空的。
	// 仅 local 驱动:S3/WebDAV 的对象列举与删除语义不同,沿用既有范围。
	localBackendIDs := make([]string, 0, len(cfg.Storage))
	for _, b := range cfg.Storage {
		if b.Driver == "local" {
			localBackendIDs = append(localBackendIDs, b.ID)
		}
	}
	mgr.Register(scanner.NewBlobGCScanner(
		db, storageMgr,
		batchSize, dryRun,
		localBackendIDs,
		// 病毒隔离副本保留期(天):到期后随 BlobGC 一并清除。
		quarantineRetentionDays,
	))
	mgr.Register(scanner.NewDedupScanner(
		db, storageMgr,
		batchSize, dryRun,
	))

	// 9. 启动
	runCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	mgr.SetContext(runCtx)

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-sigCh
		logger.Info("shutdown signal received")
		cancel()
	}()

	// 启动 HTTP API(默认仅回环 127.0.0.1:8091;跨机部署显式配置 scanner.http_addr)
	httpAddr := cfg.Scanner.HTTPAddr
	if httpAddr == "" {
		httpAddr = "127.0.0.1:8091"
	}
	go func() {
		if err := scanner.StartHTTPServer(httpAddr, mgr); err != nil {
			logger.Fatal("scanner HTTP server failed", zap.Error(err))
		}
	}()

	// 启动定时扫描循环(阻塞)。
	// ScanManager.Start 内部用 time.NewTimer(0) 立即执行首轮全量扫描,
	// 之后按 interval 周期执行;此前在 cmd 里额外 sleep 30s 再启动属于
	// 重复延迟,已移除以统一为一处。
	mgr.Start(runCtx)

	logger.Info("scloud-scanner stopped")
}
