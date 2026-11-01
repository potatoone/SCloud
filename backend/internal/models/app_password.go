package models

import "time"

// AppPassword 对应 sc_app_passwords 表,WebDAV 应用专用密码。
type AppPassword struct {
	ID       int64  `gorm:"column:id;primaryKey"`
	UserID   int64  `gorm:"column:user_id;not null"`
	Name     string `gorm:"column:name;size:64;not null"`
	Password string `gorm:"column:password;size:128;not null"`
	// Scope 作用范围,默认 all。
	Scope string `gorm:"column:scope;size:32;not null;default:all"`
	// ReadOnly 只读模式,为 true 时 WebDAV 写方法(PUT/DELETE/MKCOL/COPY/MOVE/PROPPATCH/LOCK)被拦截。
	ReadOnly bool `gorm:"column:read_only;not null;default:false"`
	// PathPrefix 受限路径前缀;认证成功后写入 context,由 PermissionService 统一强制
	// (REST / WebDAV / 列表 / 打包共用同一判定点)。
	PathPrefix string `gorm:"column:path_prefix;size:512;not null;default:''"`
	// ExpiresAt 有效期,空=永久有效。
	ExpiresAt  *time.Time `gorm:"column:expires_at"`
	LastUsedAt *time.Time `gorm:"column:last_used_at"`
	CreatedAt  time.Time  `gorm:"column:created_at;autoCreateTime"`
}

// TableName 指定表名为 sc_app_passwords。
func (AppPassword) TableName() string {
	return "sc_app_passwords"
}
