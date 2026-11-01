// Package path 提供虚拟文件路径规范化与文件系统路径安全拼接。
// normalize.go 负责防目录穿越(../ 等),所有虚拟路径以 "/" 开头规范化。
//
// 两类路径:
//   - 虚拟路径(用户文件管理器中的路径,如 /photos/2024/cat.jpg)使用 path 包,
//     分隔符恒为 "/"。
//   - 文件系统路径(本地存储实际路径)使用 filepath 包,按 OS 分隔符处理。
package path

import (
	"errors"
	"path"
	"path/filepath"
	"strings"
)

// 预定义错误。
var (
	// ErrPathTraversal 目录穿越攻击被拦截。
	ErrPathTraversal = errors.New("path: directory traversal detected")
)

// Normalize 规范化虚拟文件路径。
// 1. 将反斜杠统一为正斜杠
// 2. 清理多余的 . / .. / 多余分隔符
// 3. 确保以 "/" 开头
// 4. 去除末尾 "/"(根路径 "/" 除外)
// 任何 ".." 会被 path.Clean 解析消除,确保不会穿越到根之上。
func Normalize(p string) string {
	// 统一路径分隔符
	p = strings.ReplaceAll(p, "\\", "/")
	// 清理路径:消除 . / .. / 重复分隔符
	p = path.Clean(p)
	// 确保以 "/" 开头
	if !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	// path.Clean("/") => "/",其他路径已去除末尾 "/"
	return p
}

// Join 拼接虚拟路径的各个分段,并对结果做规范化。
// 分段中的反斜杠统一为正斜杠,空分段被跳过;无有效分段时返回根 "/"。
func Join(elem ...string) string {
	parts := make([]string, 0, len(elem))
	for _, e := range elem {
		e = strings.ReplaceAll(e, "\\", "/")
		if e == "" {
			continue
		}
		parts = append(parts, e)
	}
	if len(parts) == 0 {
		return "/"
	}
	return Normalize(strings.Join(parts, "/"))
}

// Dir 返回虚拟路径的父目录。根路径 "/" 的父目录是其自身。
func Dir(p string) string {
	d := path.Dir(Normalize(p))
	if d == "." {
		return "/"
	}
	return Normalize(d)
}

// Base 返回虚拟路径的最后一段(文件名或目录名)。
func Base(p string) string {
	return path.Base(Normalize(p))
}

// Ext 返回虚拟路径的扩展名(含前导点,如 ".txt");无扩展名时返回空串。
func Ext(p string) string {
	return path.Ext(Normalize(p))
}

// SafeJoin 把 target 安全地拼到 base 之内,用于本地存储落盘与 zip 解包。
//
// 安全策略:
//  1. 先剥离 target 的绝对路径前缀,使其退化为相对路径;
//  2. 再做规范化,若解析后仍在 base 之外(以 ".." 开头)→ 返回 ErrPathTraversal;
//  3. 最终用 filepath.Join 按平台分隔符拼接。
//
// 第 1 步是刻意的"收紧":在线解压等场景下,压缩包内可能带有 "/etc/passwd"
// 这类绝对路径成员,直接 Join 会落到 base 之外;剥离前缀后它变成 base 内的
// 普通相对路径,既不会逃逸也不会让整个解压失败。
func SafeJoin(base, target string) (string, error) {
	t := filepath.Clean(filepath.FromSlash(strings.TrimLeft(filepath.ToSlash(target), "/")))
	if t == ".." || strings.HasPrefix(t, ".."+string(filepath.Separator)) {
		return "", ErrPathTraversal
	}
	joined := filepath.Join(base, t)
	// 兜底复核:以 base 为根重新求相对路径,仍在 base 之外则判定为穿越。
	// 这一步能挡住 base 自身含 ".." 等导致的意外越界。
	rel, err := filepath.Rel(filepath.Clean(base), joined)
	if err != nil {
		return "", ErrPathTraversal
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", ErrPathTraversal
	}
	return joined, nil
}

// IsWithin 判定路径 p 是否位于 base 之内(含 p == base 的情况)。
// 注意前缀边界:"/app" 与 "/application" 不算包含关系。
func IsWithin(base, p string) bool {
	b := filepath.Clean(base)
	t := filepath.Clean(p)
	rel, err := filepath.Rel(b, t)
	if err != nil {
		return false
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return false
	}
	return !filepath.IsAbs(rel)
}

// ValidateName 校验文件/目录名的合法性,返回去首尾空白后的名字;非法时返回空串。
//
// 这是**全仓唯一的**名称校验入口。历史上有三份各自为政的校验
// (upload_service 的 sanitizeName、file_service 的 Mkdir、operation_service 的
// Rename),其中后两份漏掉了 NUL 与控制字符 —— 于是 mkdir 传 "a\u0000b" 会直达
// PostgreSQL 被拒并以 HTTP 500 暴露,而 "a\rb"/"a\nb"/"a\tb" 被原样入库,
// 在 Windows/NTFS 上根本无法落盘,后续下载与 WebDAV 同步全错乱。现统一收敛。
//
// 语义是"要么原样接受、要么判非法",**不做静默改写**:
// 旧实现先把 `\` 替换成 `/` 再取 Base,于是 "he\shescape.txt" 会被悄悄变成
// "shescape.txt" —— 用户按原名找不到自己的文件,而服务端毫无提示。
// 含路径分隔符的名字一律判非法(调用方返回 400),目录穿越与命名歧义同时消除。
func ValidateName(name string) string {
	name = strings.TrimSpace(name)
	if name == "" {
		return ""
	}
	// 路径分隔符(含 Windows 的反斜杠)、NUL 与控制字符:一律非法。
	// NUL 必须显式拦截:PostgreSQL 的 text 类型无法表示 \x00,透传会变成
	// 数据库错误并最终以 500 暴露给调用方。
	if strings.ContainsAny(name, "/\\\x00") {
		return ""
	}
	for _, r := range name {
		if r < 0x20 || r == 0x7f {
			return ""
		}
	}
	if name == "." || name == ".." {
		return ""
	}
	return name
}
