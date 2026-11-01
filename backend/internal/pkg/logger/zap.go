// Package logger 封装 go.uber.org/zap,提供结构化日志能力。
// 通过 Init 初始化全局 logger 后,可使用 Info / Warn / Error / Debug 等
// 包级便捷函数记录日志,也可通过 L() 获取底层 *zap.Logger 进行更细粒度控制。
//
// 使用示例:
//
//	if err := logger.Init("development"); err != nil {
//	    log.Fatal(err)
//	}
//	defer logger.Sync()
//
//	logger.Info("server started", zap.String("addr", ":8080"))
//	logger.Error("upload failed", zap.String("path", p), zap.Error(err))
package logger

import (
	"fmt"

	"go.uber.org/zap"
)

// defaultLogger 全局默认 logger,初始为 no-op,避免未初始化时 panic。
var defaultLogger = zap.NewNop()

// Init 初始化全局 logger。
// mode 取值 "development"(开发:控制台格式,DEBUG 级别)或
// "production"(生产:JSON 格式,INFO 级别)。
func Init(mode string) error {
	var (
		l   *zap.Logger
		err error
	)
	switch mode {
	case "development", "dev", "debug":
		l, err = zap.NewDevelopment(zap.AddCallerSkip(1))
	case "production", "prod":
		l, err = zap.NewProduction(zap.AddCallerSkip(1))
	default:
		return fmt.Errorf("logger: unknown mode %q, want \"development\" or \"production\"", mode)
	}
	if err != nil {
		return fmt.Errorf("logger: init: %w", err)
	}
	defaultLogger = l
	return nil
}

// InitWithLogger 使用外部已配置好的 *zap.Logger 替换全局 logger。
// 适用于需要自定义 zap.Config 的场景。
func InitWithLogger(l *zap.Logger) {
	if l == nil {
		return
	}
	defaultLogger = l
}

// L 返回底层 *zap.Logger,可直接用于结构化字段日志。
func L() *zap.Logger {
	return defaultLogger
}

// S 返回 SugaredLogger,支持 printf 风格日志。
func S() *zap.SugaredLogger {
	return defaultLogger.Sugar()
}

// Info 记录 INFO 级别日志。
func Info(msg string, fields ...zap.Field) {
	defaultLogger.Info(msg, fields...)
}

// Warn 记录 WARN 级别日志。
func Warn(msg string, fields ...zap.Field) {
	defaultLogger.Warn(msg, fields...)
}

// Error 记录 ERROR 级别日志。
func Error(msg string, fields ...zap.Field) {
	defaultLogger.Error(msg, fields...)
}

// Debug 记录 DEBUG 级别日志。
func Debug(msg string, fields ...zap.Field) {
	defaultLogger.Debug(msg, fields...)
}

// Fatal 记录 FATAL 级别日志,随后调用 os.Exit(1)。
func Fatal(msg string, fields ...zap.Field) {
	defaultLogger.Fatal(msg, fields...)
}

// Sync 刷新日志缓冲,通常在程序退出前(defer)调用。
func Sync() error {
	return defaultLogger.Sync()
}
