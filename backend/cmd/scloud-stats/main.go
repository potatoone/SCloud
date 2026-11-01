// Package main 是 SCloud 独立统计器入口。
package main

import (
	"context"
	"flag"
	"os"
	"os/signal"
	"syscall"

	"scloud/internal/cache"
	"scloud/internal/config"
	"scloud/internal/database"
	"scloud/internal/pkg/logger"
	"scloud/internal/repository"
	"scloud/internal/stats"

	"go.uber.org/zap"
)

func main() {
	configPath := flag.String("config", "", "配置文件路径")
	flag.Parse()

	cfg, err := config.Load(*configPath)
	if err != nil {
		logger.Fatal("config load failed", zap.Error(err))
	}
	if cfg.DB.DSN == "" {
		logger.Fatal("database DSN is empty, cannot start stats")
	}

	logMode := "production"
	if cfg.Log.Format == "console" {
		logMode = "development"
	}
	_ = logger.Init(logMode)
	defer logger.Sync()

	if !cfg.Stats.Enabled {
		logger.Info("stats disabled, exiting")
		return
	}

	// 与主进程一致的配置校验(必填项/枚举/间隔格式),避免以错误配置运行。
	if err := cfg.Validate(); err != nil {
		logger.Fatal("config validation failed", zap.Error(err))
	}

	logger.Info("scloud-stats starting")

	db, err := database.NewDB(cfg.DB)
	if err != nil {
		logger.Fatal("database init failed", zap.Error(err))
	}

	// 数据库自检:必须已由主进程完成迁移,否则明确提示并终止。
	if err := database.VerifyMigrations(db); err != nil {
		logger.Fatal("database not ready, 请先启动主进程(scloud)完成数据库迁移", zap.Error(err))
	}

	redis, err := cache.NewRedis(cfg.Redis)
	if err != nil {
		logger.Fatal("redis init failed", zap.Error(err))
	}
	defer redis.Close()

	// 从 DB KV 表覆盖 config.yaml 中的业务配置(热更)
	sr := repository.NewSettingsReader(db)
	ctx := context.Background()
	userInterval := sr.GetString(ctx, "STATS_USER_INTERVAL", cfg.Stats.UserInterval)
	storageInterval := sr.GetString(ctx, "STATS_STORAGE_INTERVAL", cfg.Stats.StorageInterval)
	fileTypeInterval := sr.GetString(ctx, "STATS_FILE_TYPE_INTERVAL", cfg.Stats.FileTypeInterval)
	systemInterval := sr.GetString(ctx, "STATS_SYSTEM_INTERVAL", cfg.Stats.SystemInterval)
	trendInterval := sr.GetString(ctx, "STATS_TREND_INTERVAL", cfg.Stats.TrendInterval)
	batchSize := sr.GetInt(ctx, "STATS_BATCH_SIZE", cfg.Stats.BatchSize)
	dryRun := sr.GetBool(ctx, "STATS_DRY_RUN", cfg.Stats.DryRun)

	// 注:原先这里还会读 STATS_SNAPSHOT_RETENTION_DAYS 并打进日志,但它没有
	// 任何实现对应物 —— 统计结果全都是带 TTL 的 Redis 缓存键,不存在需要
	// 按天保留/清理的数据(见 known-issues K28)。留着只会让人以为清理已生效。
	logger.Info("stats config loaded from DB",
		zap.String("user_interval", userInterval),
		zap.String("storage_interval", storageInterval),
		zap.String("file_type_interval", fileTypeInterval),
		zap.String("system_interval", systemInterval),
		zap.Int("batch_size", batchSize),
		zap.Bool("dry_run", dryRun))

	// 构造 repo
	userRepo := repository.NewUserRepository(db)
	nodeRepo := repository.NewNodeRepo(db)
	recycleRepo := repository.NewRecycleRepo(db)
	versionRepo := repository.NewVersionRepo(db)
	shareRepo := repository.NewShareRepo(db)
	securityLogRepo := repository.NewSecurityLogRepository(db)

	deps := &stats.Deps{
		UserRepo:        userRepo,
		NodeRepo:        nodeRepo,
		RecycleRepo:     recycleRepo,
		VersionRepo:     versionRepo,
		ShareRepo:       shareRepo,
		SecurityLogRepo: securityLogRepo,
		// 存储后端清单与主进程同一来源(config.yaml 的 storage 段)
		Backends:  cfg.Storage,
		Redis:     redis,
		BatchSize: batchSize,
		DryRun:    dryRun,
	}

	mgr := stats.NewStatsManager(redis)
	mgr.SetDB(db) // 注入 DB 供热更读取
	mgr.Register(stats.NewUserStatsCollector(deps), userInterval)
	mgr.Register(stats.NewStorageStatsCollector(deps), storageInterval)
	mgr.Register(stats.NewSystemStatsCollector(deps), systemInterval)
	mgr.Register(stats.NewFileTypeStatsCollector(deps), fileTypeInterval)
	// 趋势图数据收集器:补上 scloud:stats:trend:<type>:<days> 的写入方
	// (此前该键只有 reader,管理后台趋势卡片永远"暂无数据",见 R8 P2-7)。
	mgr.Register(stats.NewTrendStatsCollector(deps), trendInterval)

	// 启动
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

	// 启动 HTTP API(默认仅回环 127.0.0.1:8092;跨机部署显式配置 stats.http_addr)
	httpAddr := cfg.Stats.HTTPAddr
	if httpAddr == "" {
		httpAddr = "127.0.0.1:8092"
	}
	go func() {
		if err := stats.StartHTTPServer(httpAddr, mgr); err != nil {
			logger.Fatal("stats HTTP server failed", zap.Error(err))
		}
	}()

	// 启动定时统计循环(阻塞)
	mgr.Start(runCtx)

	logger.Info("scloud-stats stopped")
}
