// Package request 的个人资料与密码自助修改请求 DTO。
// 字段与前端契约(web/src/lib/api/user.ts)及 API 文档(docs/api/README.md)严格对应。
package request

import (
	"bytes"
	"encoding/json"
)

// NullableString 区分"字段缺省"与"显式 null / 空串"。
//
// 为什么需要:PATCH 语义下 `{"email": null}`(清空邮箱)与 `{"email" 缺省}`
// (不动邮箱)必须区分。用 `*string` 接收时两者都会得到 nil 指针,无法区分 ——
// 前端在"清空邮箱/头像"时正是发 null(见 web/src/pages/profile.ts)。
//
// 约定:
//   - Set=false  → 字段缺省,调用方不做修改;
//   - Set=true 且 Value=nil → 显式 null 或空串,清空该字段;
//   - Set=true 且 Value!=nil → 设置为该值(已 TrimSpace)。
type NullableString struct {
	Set   bool
	Value *string
}

// UnmarshalJSON 实现 json.Unmarshaler,记录字段是否出现以及原始值。
func (n *NullableString) UnmarshalJSON(b []byte) error {
	n.Set = true
	if bytes.Equal(bytes.TrimSpace(b), []byte("null")) {
		n.Value = nil
		return nil
	}
	var s string
	if err := json.Unmarshal(b, &s); err != nil {
		return err
	}
	n.Value = &s
	return nil
}

// UpdateProfileReq 更新个人资料请求(所有字段可选)。
// PATCH /user/profile
//
// 长度上限与 sc_users 列宽一致(nickname 64 / email 128 / avatar 256)。
type UpdateProfileReq struct {
	Nickname *string        `json:"nickname,omitempty"`
	Email    NullableString `json:"email"`
	Avatar   NullableString `json:"avatar"`
}

// ChangePasswordReq 自助修改登录密码请求。
// POST /user/password
type ChangePasswordReq struct {
	OldPassword string `json:"oldPassword" binding:"required,min=6,max=128"`
	NewPassword string `json:"newPassword" binding:"required,min=8,max=128"`
}
