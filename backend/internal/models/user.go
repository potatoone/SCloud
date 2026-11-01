package models

import "time"

// User 对应 sc_users 表,存储用户基本信息。
type User struct {
	ID       int64   `gorm:"column:id;primaryKey"`
	Username string  `gorm:"column:username;size:64;uniqueIndex;not null"`
	Email    *string `gorm:"column:email;size:128;uniqueIndex"`
	Password string  `gorm:"column:password;size:128;not null"`
	Nickname *string `gorm:"column:nickname;size:64"`
	Avatar   *string `gorm:"column:avatar;size:256"`
	// Status 账号状态:1=正常 0=禁用。
	//
	// 这里**刻意不写 `default:1`**:GORM 在 Create 时遇到"带 default 标签且值为零"
	// 的字段,会用标签里的默认值替换零值。于是 `Create(&User{Status: 0})` 会被写成
	// status = 1 —— 显式要求"禁用"却建出了启用账号,且不报错(fail-open)。
	// 定向更新(UpdateStatus / UpdateAdminFields)走的是 UPDATE,不受影响。
	//
	// 去掉标签后:显式 0 能正确落库;调用方遗漏该字段则写入 0(禁用),
	// 方向上取保守侧。数据库列本身仍保留 DEFAULT 1(见迁移 000001_init),
	// 裸 SQL 插入不加该列时依旧是启用状态。
	// 当前三处建号路径(注册 / 创建管理员 / OAuth 自动建号)都显式赋值 Status: 1。
	Status     int16      `gorm:"column:status"`
	Role       string     `gorm:"column:role;size:16;default:'user'"`
	QuotaBytes int64      `gorm:"column:quota_bytes;default:0"`
	UsedBytes  int64      `gorm:"column:used_bytes;default:0"`
	DeptPath   *string    `gorm:"column:dept_path;size:256"`
	CreatedAt  time.Time  `gorm:"column:created_at;autoCreateTime"`
	UpdatedAt  time.Time  `gorm:"column:updated_at;autoUpdateTime"`
	LastLogin  *time.Time `gorm:"column:last_login"`
	// FrozenAt 软删除(冻结)时间戳。非 NULL 表示账号已冻结(可恢复):冻结后无法登录,
	// 但个人空间文件与分享原样保留,解冻(frozen_at 置空)即恢复,不做任何文件搬迁/删除。
	FrozenAt *time.Time `gorm:"column:frozen_at"`
}

// TableName 指定表名为 sc_users。
func (User) TableName() string {
	return "sc_users"
}
