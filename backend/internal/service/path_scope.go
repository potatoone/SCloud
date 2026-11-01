// Package service 的应用密码路径限域上下文。
//
// 为什么用 context.Context 而不是 UserContext 字段:后端存在大量只接收 userID
// 的适配器(见 cmd/scloud/main.go 的 permCheckerAdapter / nodePermCheckerAdapter),
// 它们在 service 边界上重新构造 UserContext,无法携带调用方填入的限域字段。
// 而 ctx 一定来自 HTTP 请求(或后台任务的 Background),因此把限域信息挂在 ctx 上,
// 才能让 REST、WebDAV、zip 打包、分享下载等全部链路共用同一个判定点。
package service

import (
	"context"
	"strings"

	pkgpath "scloud/internal/pkg/path"
)

// pathScopeKey 是本包私有的 context key,避免与其它包冲突。
type pathScopeKey struct{}

// WithPathScope 把应用密码的受限路径前缀注入标准 context。
// 仅应由 REST / WebDAV 认证中间件在确认凭证仍有效后调用;空前缀表示不限域。
func WithPathScope(ctx context.Context, prefix string) context.Context {
	prefix = strings.TrimSpace(prefix)
	if prefix == "" || ctx == nil {
		return ctx
	}
	return context.WithValue(ctx, pathScopeKey{}, pkgpath.Normalize(prefix))
}

// PathScopeFromContext 取出当前请求的应用密码路径限域前缀;空串表示不限域。
func PathScopeFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	v, _ := ctx.Value(pathScopeKey{}).(string)
	return v
}

// pathAllowed 判定路径是否落在应用密码的受限前缀内。
//
// 两边都经 pkgpath.Normalize 规范化(消除 . / .. / 重复分隔符),再按「相等或
// 前缀 + /」比较,避免 "/app" 误放行 "/application",也不依赖 filepath 在
// Windows 与 POSIX 上的分隔符差异。
func pathAllowed(ctx context.Context, p string) bool {
	prefix := PathScopeFromContext(ctx)
	if prefix == "" {
		return true
	}
	t := pkgpath.Normalize(p)
	return t == prefix || strings.HasPrefix(t, prefix+"/")
}
