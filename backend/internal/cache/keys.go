// Package cache 定义 Redis 缓存层。
//
// keys.go 集中定义全部 Redis key 前缀常量与构造函数,
// 避免散落在各 service / repository 中的魔法字符串。
//
// 命名规范: scloud:<category>:<identifier>
package cache

import (
	"fmt"
	"strconv"
)

// KeyPrefix 是所有 SCloud Redis key 的全局前缀。
const KeyPrefix = "scloud"

// Key 前缀常量,各业务模块按需拼接。
const (
	// KeySession 会话/Refresh Token 缓存: scloud:session:<token>
	KeySession = "scloud:session"

	// KeySessionRotated 会话轮转别名: scloud:session:rotated:<old_token> -> <new_token>
	// 用于多标签页并发刷新时,让已被轮转掉的旧 token 在宽限期内仍能换到新 token。
	KeySessionRotated = "scloud:session:rotated"

	// KeyShare 分享链接缓存: scloud:share:<token>
	KeyShare = "scloud:share"

	// KeyNode 文件节点缓存: scloud:node:<id>
	KeyNode = "scloud:node"

	// KeyNodePath 按路径索引的节点缓存: scloud:node:path:<path>
	KeyNodePath = "scloud:node:path"

	// KeyUser 用户信息缓存: scloud:user:<id>
	KeyUser = "scloud:user"

	// KeyUserByUsername 按用户名索引的用户缓存: scloud:user:username:<name>
	KeyUserByUsername = "scloud:user:username"

	// KeyRateLimit 限流计数器: scloud:ratelimit:<scope>:<key>
	KeyRateLimit = "scloud:ratelimit"

	// KeyLock WebDAV 锁: scloud:lock:<path>
	KeyLock = "scloud:lock"

	// KeyQuota 用户配额用量缓存: scloud:quota:<user_id>
	KeyQuota = "scloud:quota"

	// KeySetting 系统设置缓存: scloud:setting:<key>
	KeySetting = "scloud:setting"

	// KeyUpload 分片上传会话状态: scloud:upload:<upload_id>
	KeyUpload = "scloud:upload"

	// KeyAppPassword WebDAV 应用密码缓存: scloud:apppass:<user_id>:<password_hash>
	KeyAppPassword = "scloud:apppass"

	// KeyAccountGuard 账户状态/角色快照: scloud:accountguard:<user_id>
	// 已签发 access token 无法感知账号变更(禁用/降权),中间件据此回查当前状态。
	KeyAccountGuard = "scloud:accountguard"

	// KeyAccessTokenBlacklist 已吊销 access token 黑名单(按 jti): scloud:accesstoken:blacklist:<jti>
	KeyAccessTokenBlacklist = "scloud:accesstoken:blacklist"
	// KeyAccessTokenUserBlacklist 用户级 access token 吊销标记: scloud:accesstoken:userblacklist:<user_id>
	// 登出/改密/吊销会话/禁用 时设置,VerifyAccessToken 命中即拒绝,且随 AccessTTL 自动过期。
	KeyAccessTokenUserBlacklist = "scloud:accesstoken:userblacklist"

	// KeyUserPerms 有效权限缓存: scloud:perm:<user_id>:<path>
	KeyUserPerms = "scloud:perm"

	// KeyUserGroupIDs "用户-组"归属缓存: scloud:perm:groups:<user_id>
	// 注意与 KeyUserPerms 同前缀,但第三段是 "groups" 而非数字,
	// 因此按 scloud:perm:<数字>:* 做的模式删除不会误伤它。
	KeyUserGroupIDs = "scloud:perm:groups"

	// KeyOAuthState OAuth state 防 CSRF: scloud:oauth:state:<state>
	KeyOAuthState = "scloud:oauth:state"

	// KeyOAuthBindState OAuth 账号绑定 state 防 CSRF: scloud:oauth:bind:state:<state>
	// 值与登录用 state 不同:登录 state 存 providerID,绑定 state 存发起绑定的 userID。
	KeyOAuthBindState = "scloud:oauth:bind:state"

	// KeyLockToken WebDAV 锁详情: scloud:lock:token:<token>
	KeyLockToken = "scloud:lock:token"

	// KeyLockUser WebDAV 用户级锁索引: scloud:lock:user:<user>:tokens / scloud:lock:user:<user>:path:<root>
	KeyLockUser = "scloud:lock:user"

	// KeyOrgSyncRunning 组织同步运行标志(SetNX 防重入): scloud:org_sync:running
	KeyOrgSyncRunning = "scloud:org_sync:running"

	// KeyOrgSyncResult 组织同步上次结果(JSON): scloud:org_sync:result
	KeyOrgSyncResult = "scloud:org_sync:result"

	// KeyScanner 扫描器运行锁前缀: scloud:scanner:<name>
	// (由 scloud-scanner 进程写入,主服务只读/展示)
	KeyScanner = "scloud:scanner"

	// KeyIndexerCursor 索引器增量同步游标: scloud:indexer:cursor
	KeyIndexerCursor = "scloud:indexer:cursor"

	// KeyStats 统计进程写入的前缀: scloud:stats:<metric>
	KeyStats = "scloud:stats"

	// KeyStatsSystem 系统全局统计: scloud:stats:system
	KeyStatsSystem = "scloud:stats:system"

	// KeyStatsUsers 用户空间排行: scloud:stats:users
	KeyStatsUsers = "scloud:stats:users"

	// KeyStatsStorage 存储后端用量: scloud:stats:storage
	KeyStatsStorage = "scloud:stats:storage"

	// KeyStatsStorageTotal 存储后端用量汇总: scloud:stats:storage:total
	KeyStatsStorageTotal = "scloud:stats:storage:total"

	// KeyStatsFileTypes 文件类型分布: scloud:stats:filetypes
	KeyStatsFileTypes = "scloud:stats:filetypes"

	// KeyStatsTrend 趋势图前缀,实际 key 为 scloud:stats:trend:<type>:<days>
	KeyStatsTrend = "scloud:stats:trend"

	// KeyStatsStatus 统计器运行状态: scloud:stats:status
	KeyStatsStatus = "scloud:stats:status"

	// KeyStatsUser 单个用户空间统计前缀: scloud:stats:user:<user_id>
	KeyStatsUser = "scloud:stats:user"

	// KeyOfficeSnapshot 协作房间 Y.Doc 压缩快照: scloud:office:snapshot:<path>
	// 房间销毁时写入、重建时回填;内容变化(sha 指纹不一致)即失效。
	KeyOfficeSnapshot = "scloud:office:snapshot"

	// KeyOfficeRevoke 协作会话撤销标记: scloud:office:revoke:<user_id>
	// 值为撤销时刻(Unix 毫秒),TTL 与协作票据一致。office 服务轮询该标记,
	// 命中即关闭该用户已建连的会话并拒绝其重连(close code 4403)。
	KeyOfficeRevoke = "scloud:office:revoke"
)

// ---- Key 构造函数 ----

// SessionKey 构造会话缓存 key: scloud:session:<token>。
func SessionKey(token string) string {
	return fmt.Sprintf("%s:%s", KeySession, token)
}

// RotatedSessionKey 构造会话轮转别名 key: scloud:session:rotated:<old_token>。
func RotatedSessionKey(oldToken string) string {
	return fmt.Sprintf("%s:%s", KeySessionRotated, oldToken)
}

// ShareKey 构造分享缓存 key: scloud:share:<token>。
func ShareKey(token string) string {
	return fmt.Sprintf("%s:%s", KeyShare, token)
}

// NodeKey 构造节点缓存 key: scloud:node:<id>。
func NodeKey(id int64) string {
	return fmt.Sprintf("%s:%d", KeyNode, id)
}

// NodePathKey 构造按路径索引的节点缓存 key: scloud:node:path:<path>。
func NodePathKey(path string) string {
	return fmt.Sprintf("%s:%s", KeyNodePath, path)
}

// UserKey 构造用户缓存 key: scloud:user:<id>。
func UserKey(id int64) string {
	return fmt.Sprintf("%s:%d", KeyUser, id)
}

// UserByUsernameKey 构造按用户名索引的用户缓存 key: scloud:user:username:<name>。
func UserByUsernameKey(username string) string {
	return fmt.Sprintf("%s:%s", KeyUserByUsername, username)
}

// RateLimitKey 构造限流计数器 key: scloud:ratelimit:<scope>:<key>。
// scope 例如 "login"、"share"、"upload"。
func RateLimitKey(scope, key string) string {
	return fmt.Sprintf("%s:%s:%s", KeyRateLimit, scope, key)
}

// LockKey 构造 WebDAV 锁 key: scloud:lock:<path>。
func LockKey(path string) string {
	return fmt.Sprintf("%s:%s", KeyLock, path)
}

// QuotaKey 构造用户配额用量缓存 key: scloud:quota:<user_id>。
func QuotaKey(userID int64) string {
	return fmt.Sprintf("%s:%s", KeyQuota, strconv.FormatInt(userID, 10))
}

// SettingKey 构造系统设置缓存 key: scloud:setting:<key>。
func SettingKey(key string) string {
	return fmt.Sprintf("%s:%s", KeySetting, key)
}

// UploadKey 构造分片上传会话 key: scloud:upload:<upload_id>。
func UploadKey(uploadID string) string {
	return fmt.Sprintf("%s:%s", KeyUpload, uploadID)
}

// AppPasswordKey 构造应用密码缓存 key: scloud:apppass:<user_id>:<password_hash>。
func AppPasswordKey(userID int64, passwordHash string) string {
	return fmt.Sprintf("%s:%d:%s", KeyAppPassword, userID, passwordHash)
}

// AccountGuardKey 构造账户状态快照 key: scloud:accountguard:<user_id>。
func AccountGuardKey(userID int64) string {
	return fmt.Sprintf("%s:%d", KeyAccountGuard, userID)
}

// AccessTokenBlacklistKey 构造已吊销 access token 黑名单 key(按 jti)。
func AccessTokenBlacklistKey(jti string) string {
	return fmt.Sprintf("%s:%s", KeyAccessTokenBlacklist, jti)
}

// AccessTokenUserBlacklistKey 构造用户级 access token 吊销标记 key。
func AccessTokenUserBlacklistKey(userID int64) string {
	return fmt.Sprintf("%s:%d", KeyAccessTokenUserBlacklist, userID)
}

// UserPermCacheKey 构造有效权限缓存 key: scloud:perm:<user_id>:<path>。
func UserPermCacheKey(userID int64, path string) string {
	return fmt.Sprintf("%s:%d:%s", KeyUserPerms, userID, path)
}

// UserPermsPattern 构造"某用户全部有效权限缓存"的 SCAN 模式: scloud:perm:<user_id>:*。
// 用于按用户整体吊销(成员退出用户组、组被删除)。
func UserPermsPattern(userID int64) string {
	return fmt.Sprintf("%s:%d:*", KeyUserPerms, userID)
}

// UserGroupIDsKey 构造"用户-组"归属缓存 key: scloud:perm:groups:<user_id>。
func UserGroupIDsKey(userID int64) string {
	return fmt.Sprintf("%s:%d", KeyUserGroupIDs, userID)
}

// OAuthStateKey 构造 OAuth state 防 CSRF key: scloud:oauth:state:<state>。
func OAuthStateKey(state string) string {
	return fmt.Sprintf("%s:%s", KeyOAuthState, state)
}

// OAuthBindStateKey 构造 OAuth 账号绑定 state key: scloud:oauth:bind:state:<state>。
func OAuthBindStateKey(state string) string {
	return fmt.Sprintf("%s:%s", KeyOAuthBindState, state)
}

// OfficeSnapshotKey 构造协作快照 key: scloud:office:snapshot:<path>。
func OfficeSnapshotKey(path string) string {
	return fmt.Sprintf("%s:%s", KeyOfficeSnapshot, path)
}

// OfficeRevokeKey 构造协作会话撤销 key: scloud:office:revoke:<user_id>。
func OfficeRevokeKey(userID int64) string {
	return fmt.Sprintf("%s:%d", KeyOfficeRevoke, userID)
}
