// Package response 定义统一响应体、构造器及通用响应 DTO。
// 文件相关响应 DTO 见 file_resp.go,错误码见 error.go。
package response

// ApiResult 统一响应体。
// code === 0 表示成功,code !== 0 表示失败(错误码见 error.go)。
type ApiResult struct {
	Code    int         `json:"code"`
	Message string      `json:"message"`
	Data    interface{} `json:"data,omitempty"`
}

// OK 成功响应构造器。
func OK(data interface{}) ApiResult {
	return ApiResult{Code: 0, Message: "ok", Data: data}
}

// Fail 失败响应构造器。
func Fail(code int, msg string) ApiResult {
	return ApiResult{Code: code, Message: msg}
}

// ============================================================================
// 认证相关响应 DTO
// ============================================================================

// LoginData 登录响应数据。
type LoginData struct {
	User UserDTO `json:"user"`
}

// UserDTO 用户信息 DTO(用于登录响应 / 当前用户信息)。
type UserDTO struct {
	ID         string `json:"id"`
	Username   string `json:"username"`
	Nickname   string `json:"nickname,omitempty"`
	Avatar     string `json:"avatar,omitempty"`
	Email      string `json:"email,omitempty"`
	Role       string `json:"role"`                 // admin / user
	Status     int    `json:"status"`               // 1=正常 0=禁用
	UsedBytes  int64  `json:"usedBytes"`            // 已用空间
	QuotaBytes int64  `json:"quotaBytes,omitempty"` // 配额,0=不限
}

// ============================================================================
// 应用密码相关响应 DTO
// ============================================================================

// AppPasswordDTO 应用密码信息(列表项,不含明文)。
//
// 限域属性(readOnly / scope / pathPrefix / expiresAt)必须回传给用户:
// 否则使用者无从知道自己签发的凭证是只读还是全读写、什么时候过期。
type AppPasswordDTO struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	LastUsed   string `json:"lastUsed,omitempty"`
	CreatedAt  string `json:"createdAt"`
	ReadOnly   bool   `json:"readOnly"`
	Scope      string `json:"scope"`
	PathPrefix string `json:"pathPrefix,omitempty"`
	ExpiresAt  string `json:"expiresAt,omitempty"`
}

// AppPasswordCreatedDTO 创建应用密码响应(明文仅返回一次)。
type AppPasswordCreatedDTO struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Password  string `json:"password"` // 明文密码,仅创建时返回一次
	CreatedAt string `json:"createdAt"`
}

// ============================================================================
// OAuth / 外部身份相关响应 DTO
// ============================================================================

// OAuthProviderDTO 已启用的 OAuth provider 信息(前端渲染按钮)。
type OAuthProviderDTO struct {
	Provider string `json:"provider"` // github/google/oidc 等 OAuth 提供商 ID
	Name     string `json:"name"`     // 显示名
	Icon     string `json:"icon,omitempty"`
}

// ExternalIdentityDTO 已绑定的第三方身份信息。
type ExternalIdentityDTO struct {
	ID         string `json:"id"`
	Provider   string `json:"provider"`
	ExternalID string `json:"externalId"`
	CreatedAt  string `json:"createdAt"`
}

// ============================================================================
// 分享相关响应 DTO
// ============================================================================

// ShareCreateResultDTO 创建分享响应。
type ShareCreateResultDTO struct {
	ID          string `json:"id"`
	Token       string `json:"token"`
	URL         string `json:"url"`
	HasPassword bool   `json:"hasPassword"`
}

// ShareVerifyResultDTO 分享密码校验结果(POST /s/:token/verify)。
//
// Verified 必须显式下发 true:前端 share.ts 的 ShareVerifyResult 声明了
// verified 字段并以 result.verified 判断成败,若响应体不带 data 会读到
// undefined,进而被上层 catch 吞掉、统一提示"验证失败"。
type ShareVerifyResultDTO struct {
	Verified bool `json:"verified"`
}

// ShareInfoDTO 分享元信息(公开访问,GET /s/:token)。
type ShareInfoDTO struct {
	Name         string `json:"name"`
	IsDir        bool   `json:"isDir"`
	NeedPassword bool   `json:"needPassword"`
	ExpireAt     string `json:"expireAt,omitempty"`
}

// ============================================================================
// WebDAV 信息响应 DTO
// ============================================================================

// WebDAVInfoDTO WebDAV 挂载信息。
type WebDAVInfoDTO struct {
	URL      string `json:"url"`
	Username string `json:"username"`
}

// ============================================================================
// 回收站相关响应 DTO
// ============================================================================

// TrashItemDTO 回收站条目。
type TrashItemDTO struct {
	ID        string `json:"id"`
	Path      string `json:"path"` // 原路径
	Name      string `json:"name"`
	IsDir     bool   `json:"isDir"`
	Size      int64  `json:"size"`
	DeletedAt string `json:"deletedAt"`
	ExpireAt  string `json:"expireAt,omitempty"` // 自动清理时间
}

// ============================================================================
// 收藏相关响应 DTO
// ============================================================================

// FavoriteDTO 收藏条目。
type FavoriteDTO struct {
	NodeID    string `json:"nodeId"`
	Path      string `json:"path"`
	Name      string `json:"name"`
	IsDir     bool   `json:"isDir"`
	CreatedAt string `json:"createdAt"`
}

// ============================================================================
// 组织同步相关响应 DTO
// ============================================================================

// OrgSyncStatusDTO 组织同步状态。
type OrgSyncStatusDTO struct {
	LastSyncAt string `json:"lastSyncAt,omitempty"`
	Changes    int    `json:"changes"`
	Errors     int    `json:"errors"`
	Running    bool   `json:"running"`
	Message    string `json:"message,omitempty"`
}

// ============================================================================
// 系统设置相关响应 DTO
// ============================================================================

// SettingDTO 系统设置键值对。
type SettingDTO struct {
	Key   string      `json:"key"`
	Value interface{} `json:"value"`
}

// SettingSchemaDTO 设置项 schema(类型 / 范围 / 默认值 / 归属进程)。
type SettingSchemaDTO struct {
	Key     string `json:"key"`
	Desc    string `json:"desc"`
	Type    string `json:"type"` // bool / int / string / list
	Default string `json:"default"`
	Min     *int64 `json:"min,omitempty"`
	Max     *int64 `json:"max,omitempty"`
	// Group 归属进程:core / scanner / stats / indexer。
	// 前端据此把配置分到系统设置页与三个独立进程面板 —— 不下发的话前端只能
	// 自己硬编码 key 清单,而那正是"同一项在两处都能改、标签还各写一套"的成因。
	Group string `json:"group"`
	// Sensitive 敏感项:前端渲染为密码框,且"留空=不修改"(值不会明文下发)。
	Sensitive bool `json:"sensitive"`
}

// ============================================================================
// 管理后台统计响应 DTO
// ============================================================================

// StatsResultDTO 统计数据响应(通用结构,具体内容由各统计端点决定)。
type StatsResultDTO struct {
	Data interface{} `json:"data"`
}
