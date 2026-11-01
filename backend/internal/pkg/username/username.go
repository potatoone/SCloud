// Package username 提供用户名规范化工具。
//
// 背景(P0-5):系统此前从不对 username 做大小写归一化,所有消费方(建号落库、
// 登录查找、个人家目录 /home/<username> 拼接、分享/ACL 按名搜索)都用"原始大小写"。
// 一旦以不同大小写引用同一账号(登录输入、WebDAV URL、迁移回填),就会映射到错误
// 或不存在的个人空间,功能整体不可用。
//
// 修复策略:以"小写 + 去空白"作为用户名的规范形态。
//   - 新建账号时统一归一化后落库(物理存储路径也随之小写,保持一致);
//   - 按名查找一律大小写不敏感(见 repository.FindByUsername 的 LOWER 比较);
//   - WebDAV 路径映射以认证态的规范用户名(而非 URL 原始大小写)为准。
//
// 由此既兼容历史大小写混用的存量账号,又杜绝大小写变体造成的新错位。
package username

import "strings"

// Normalize 将用户名规范为小写并去除首尾空白,作为系统在存储与查找时使用的唯一
// 规范形态。调用方(建号入口、按名查找)都应先经过此函数,消除大小写变体差异。
func Normalize(raw string) string {
	return strings.ToLower(strings.TrimSpace(raw))
}
