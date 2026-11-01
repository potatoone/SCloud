// Package response 的用户自定义应用响应 DTO。
// 字段与 API 文档(docs/api/README.md)严格对应。
//
// 注意:response/* 归 CONTRACT 独占,本文件按文档定义创建,待 CONTRACT 确认。
package response

// UserAppDTO 用户自定义应用信息。
type UserAppDTO struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Icon          string `json:"icon,omitempty"`
	URL           string `json:"url"`
	EnableFileAPI bool   `json:"enableFileApi"`
	SortOrder     int    `json:"sortOrder"`
}
