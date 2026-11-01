// Package version 提供应用版本信息,支持通过 ldflags 在编译时注入。
//
// 编译注入示例:
//
//	go build -ldflags "\
//	  -X 'scloud/internal/version.Version=v1.0.0' \
//	  -X 'scloud/internal/version.GitCommit=$(git rev-parse --short HEAD)' \
//	  -X 'scloud/internal/version.BuildTime=$(date -u +%Y-%m-%dT%H:%M:%SZ)'"
package version

// Version 当前发布版本号,默认 "dev",可通过 ldflags 注入。
var Version = "dev"

// GitCommit 当前构建对应的 Git 提交短哈希,默认 "unknown"。
var GitCommit = "unknown"

// BuildTime 当前构建时间(UTC),默认 "unknown"。
var BuildTime = "unknown"

// String 返回可读的版本信息字符串,格式: Version (commit:xxx, built:xxx)。
func String() string {
	return Version + " (commit:" + GitCommit + ", built:" + BuildTime + ")"
}
