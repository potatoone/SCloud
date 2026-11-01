// Package request 的用户自定义应用请求 DTO。
// 字段与 API 文档(docs/api/README.md)严格对应。
//
// 注意:request/* 归 CONTRACT 独占,本文件按文档定义创建,待 CONTRACT 确认。
package request

// CreateUserAppReq 创建用户应用请求。
// POST /user/apps
type CreateUserAppReq struct {
	Name          string `json:"name" binding:"required,min=1,max=64"`
	Icon          string `json:"icon,omitempty" binding:"max=256"`
	URL           string `json:"url" binding:"required,max=1024"`
	EnableFileAPI bool   `json:"enableFileApi"`
}

// UpdateUserAppReq 更新用户应用请求(所有字段可选,仅非 nil 字段参与更新)。
// PATCH /user/apps/:id
type UpdateUserAppReq struct {
	Name          *string `json:"name,omitempty" binding:"omitempty,min=1,max=64"`
	Icon          *string `json:"icon,omitempty" binding:"omitempty,max=256"`
	URL           *string `json:"url,omitempty" binding:"omitempty,max=1024"`
	EnableFileAPI *bool   `json:"enableFileApi,omitempty"`
}

// ReorderUserAppsReq 批量排序请求。
// PUT /user/apps/order
type ReorderUserAppsReq struct {
	IDs []string `json:"ids" binding:"required,min=1,dive,required"`
}
