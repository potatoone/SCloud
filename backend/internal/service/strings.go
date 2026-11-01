// Package service —— 通用字符串助手。
//
// 从 auth_service.go 拆出(K30):OAuth 适配器与设置读取器都会用到,
// 因此放到与认证域无关的独立文件,而不是塞回某个 auth_*.go。

package service

// getString 从 map 中安全提取字符串值。
func getString(m map[string]interface{}, key string) string {
	if v, ok := m[key]; ok {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return ""
}

// firstNonEmpty 返回第一个非空字符串。
func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}
