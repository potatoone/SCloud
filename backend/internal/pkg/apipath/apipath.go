// Package apipath 定义 REST API 的公共路径前缀。
//
// 存在理由:路由注册(router 包)与"生成对外 URL"(service 包)都需要知道
// 接口挂载在哪个前缀下。此前两处各自硬编码,service 侧拼出的分享链接缺少
// /api/v1 前缀,导致用户复制链接后直接 404;而 service 不能反向 import
// http/router(会成环:router → handler → service → router),因此前缀必须
// 下沉到一个无依赖的公共包,由两侧共同引用,杜绝再次漂移。
package apipath

// Prefix 是全部 REST 接口的挂载前缀(含前导斜杠,不含尾斜杠)。
const Prefix = "/api/v1"

// Join 把若干相对路径段拼到 API 前缀下,返回以斜杠分隔的绝对路径。
//
// 用法: Join("/s/", token) → "/api/v1/s/<token>"。
// 空段会被忽略,避免产生重复斜杠。
func Join(segments ...string) string {
	out := Prefix
	for _, seg := range segments {
		if seg == "" {
			continue
		}
		if out != "" && out[len(out)-1] != '/' && seg[0] != '/' {
			out += "/"
		}
		out += seg
	}
	return out
}
