// Package officedoc 定义自研 Office 文档格式(swd 文档 / sxl 表格 / spt 演示)
// 的**单一来源**,供协作准入、二进制覆写准入、版本保存三处引用。
//
// 背景:这三处历史上各有一份扩展名口径 ——
//   - 协作准入:office_handler.isCollabExt(硬编码)
//   - 版本保存:text_editor_service.shouldVersion(配置驱动 WhitelistExt)
//   - 二进制覆写准入(/files/binary):**根本不存在**
//
// 于是 PUT /files/binary 可以在有写权限的前提下把任意 .txt/.pdf/.zip 覆盖成
// 任意字节(实测 .txt 21 字节 → 37 字节、200、内容被替换),而该端点的注释
// 自称"自研文档格式专用"。本包把协作准入与二进制覆写准入收敛到同一常数。
package officedoc

import "strings"

// officeExts 自研文档格式的扩展名(不带前导点,小写)。
var officeExts = []string{"swd", "sxl", "spt"}

// NormalizeExt 归一化扩展名:去掉前导点并转小写。
//
// 这一步不能省:落库时 ext 取自 path.Ext(name),形如 ".swd";而配置里的
// 白名单按不带点书写。漏掉归一化会让白名单永远不命中 —— 历史上这个坑在
// isCollabExt 上真实发生过(见 docs/testing/collab.md):协作票据一律签不出来、
// 前端静默回退单机,且不产生任何错误日志。
func NormalizeExt(ext string) string {
	return strings.ToLower(strings.TrimPrefix(ext, "."))
}

// IsOfficeExt 判定扩展名是否为自研文档格式。
// 同时接受 ".swd"/"swd"/"SwD" 等写法。
func IsOfficeExt(ext string) bool {
	switch NormalizeExt(ext) {
	case "swd", "sxl", "spt":
		return true
	}
	return false
}

// Exts 返回当前支持的自研文档扩展名集合(小写、无前导点)。
// 供不变式测试使用:确保各消费方的口径永不与此处分叉。
func Exts() []string {
	out := make([]string, len(officeExts))
	copy(out, officeExts)
	return out
}
