// Package request 定义 HTTP 请求 DTO,带 Gin binding 验证标签。
// 字段与 API 文档(docs/api/README.md)严格对应。
package request

import "time"

// ShareCreateReq 创建分享请求。
// POST /shares
type ShareCreateReq struct {
	Path string `json:"path" binding:"required"` // 分享的文件/目录路径
	// Remark 分享备注(必填,≤100 字符)。
	//
	// 必填是**有意为之**,不是遗漏:分享链接一旦发出就独立于 ACL 权限体系
	// (之后改目录权限不会让它失效),因此"链接管理"是唯一的失效手段,而备注是
	// 用户辨认"这条链接给谁、为何发"的几乎唯一线索。缺失备注的链接在列表里
	// 只剩文件名与过期时间,时间一长无从判断该撤销哪一条。
	// 真正的一致性校验在 service 层(share_service.go:174-181),这里是第一道防线。
	Remark       string     `json:"remark" binding:"required,min=1,max=100"`
	Password     string     `json:"password"`     // 访问密码(可选,空=免密)
	ExpireAt     *time.Time `json:"expireAt"`     // 过期时间(nil=永久)
	MaxDownloads *int       `json:"maxDownloads"` // 最大下载次数(nil=不限)
}

// ShareUpdateReq 更新分享请求(备注 / 密码 / 有效期 / 限额)。
// PATCH /shares/:id
// 所有字段使用指针类型,仅更新非 nil 字段(PATCH 语义)。
type ShareUpdateReq struct {
	// Remark 新备注。备注为必填项,因此不允许改成空串(omitempty 只跳过 nil,
	// 空串会命中 min=1 而被拒);真正的校验同样在 service 层。
	Remark       *string    `json:"remark" binding:"omitempty,min=1,max=100"` // 新备注
	Password     *string    `json:"password"`                                 // 新密码(空字符串=取消密码保护)
	ExpireAt     *time.Time `json:"expireAt"`                                 // 新过期时间
	MaxDownloads *int       `json:"maxDownloads"`                             // 新下载限额
}

// ShareVerifyReq 分享密码验证请求。
// POST /s/:token/verify
type ShareVerifyReq struct {
	Password string `json:"password" binding:"required"` // 访问密码
}
