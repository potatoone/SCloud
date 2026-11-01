// Package daemonauth 为独立进程(scanner/stats/indexer)的轻量 HTTP API
// 提供监听地址覆盖与共享 token 认证。
//
// 安全模型:
//   - 监听地址默认为配置里的 127.0.0.1:80xx(仅回环;各进程的 http_addr/listen_addr
//     默认值均为回环),可用环境变量 SCLOUD_DAEMON_HOST 覆盖为主机名/IP;跨机部署
//     必须显式覆盖,否则外部无法访问;
//   - 环境变量 SCLOUD_DAEMON_TOKEN 非空时,要求请求头 X-Daemon-Token 与之匹配
//     (恒定时间比较),否则返回 401;
//   - SCLOUD_DAEMON_TOKEN 为空时,仅允许本机(loopback)访问,跨机请求返回 403。
package daemonauth

import (
	"crypto/subtle"
	"net"
	"net/http"
	"os"
	"strings"
)

// TokenHeader daemon token 请求头。
const TokenHeader = "X-Daemon-Token"

// envDaemonToken daemon 共享 token 环境变量。
const envDaemonToken = "SCLOUD_DAEMON_TOKEN"

// envDaemonHost daemon 监听主机覆盖环境变量。
const envDaemonHost = "SCLOUD_DAEMON_HOST"

// DaemonHost 返回环境变量 SCLOUD_DAEMON_HOST 配置的监听主机,未设置时返回空串。
func DaemonHost() string {
	return strings.TrimSpace(os.Getenv(envDaemonHost))
}

// Token 返回环境变量 SCLOUD_DAEMON_TOKEN 配置的共享 token,未设置时返回空串。
// 供主进程代理(daemon_handler)与健康探测(monitor)转发认证头使用。
func Token() string {
	return os.Getenv(envDaemonToken)
}

// Addr 返回覆盖了监听主机的地址。
// SCLOUD_DAEMON_HOST 未设置时原样返回 defaultAddr;
// 设置时将 defaultAddr 的主机部分替换为该值(defaultAddr 形如 ":8091" 或 "0.0.0.0:8091")。
func Addr(defaultAddr string) string {
	host := DaemonHost()
	if host == "" {
		return defaultAddr
	}
	if _, port, err := net.SplitHostPort(defaultAddr); err == nil && port != "" {
		return net.JoinHostPort(host, port)
	}
	return host
}

// Middleware 返回 daemon API 认证中间件。
// 行为见包注释。每次请求时读取 token 环境变量已缓存于构造时,进程内不热更。
func Middleware(next http.Handler) http.Handler {
	token := os.Getenv(envDaemonToken)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if token != "" {
			got := r.Header.Get(TokenHeader)
			if got == "" || subtle.ConstantTimeCompare([]byte(got), []byte(token)) != 1 {
				http.Error(w, `{"error":"unauthorized: invalid or missing `+TokenHeader+`"}`, http.StatusUnauthorized)
				return
			}
			next.ServeHTTP(w, r)
			return
		}
		// 未配置 token: 仅允许本机访问(配合 127.0.0.1 绑定)
		if !isLocalRequest(r) {
			http.Error(w, `{"error":"forbidden: daemon allows local access only, set SCLOUD_DAEMON_TOKEN to enable remote"}`, http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// ListenAndServe 以覆盖后的地址启动 daemon HTTP 服务(含认证中间件)。
func ListenAndServe(addr string, h http.Handler) error {
	return http.ListenAndServe(Addr(addr), Middleware(h))
}

// isLocalRequest 判断请求是否来自本机(loopback)。
// RemoteAddr 是 TCP 对端地址,不可被客户端伪造。
func isLocalRequest(r *http.Request) bool {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip := net.ParseIP(strings.TrimSpace(host))
	return ip != nil && ip.IsLoopback()
}
