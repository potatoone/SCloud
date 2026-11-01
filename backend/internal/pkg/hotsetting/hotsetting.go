// Package hotsetting 定义"热更设置"的读取契约。
//
// 用途:让业务服务在运行期读取 sc_settings KV 表中的开关,而不是把配置在
// 启动时固化成结构体字段。
//
// 背景:管理后台的"系统设置"页把 USER_REGISTRATION、VERSIONING_ENABLED 等键
// 渲染成可编辑开关,但这些键此前**没有任何运行期消费者** —— 注册门禁只读
// config.Auth.EnableRegister(startup 固化),版本控制只读 config.Versioning
// .Enabled(同样是 startup 固化)。运营者在后台拨动开关后毫无效果,也不会收到
// 任何提示(见 docs/operations/known-issues.md 的 K8)。
//
// 本包只定义接口,实现由 service.settingService 提供,以此打断
// "service 包内部互相依赖"的耦合:AuthService/TextEditorService 不需要知道
// settingService 的存在,main.go 负责注入。
package hotsetting

// Reader 读取布尔型热更设置。
type Reader interface {
	// GetBool 返回 key 的当前值;键不存在或解析失败时返回 def。
	GetBool(key string, def bool) bool
}

// 设置键名常量 —— 与 service.settingService.initSchema 中的 schema key 对齐。
const (
	// KeyUserRegistration 是否允许公开注册(schema: USER_REGISTRATION)。
	KeyUserRegistration = "USER_REGISTRATION"
	// KeyVersioningEnabled 是否开启版本控制(schema: VERSIONING_ENABLED)。
	KeyVersioningEnabled = "VERSIONING_ENABLED"
)
