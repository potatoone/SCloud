// Package router 集中注册全部 REST 路由与 WebDAV handler 挂载。
//
// 路由分为三组:
//   - public:无需认证(login / register / refresh / share 公开访问 / OAuth 回调)
//   - authed:需认证(文件 / 上传 / 下载 / 操作 / 分享管理 / 收藏 / 回收站 / 搜索 / 预览 / 个人信息)
//   - admin:需认证 + 管理员(用户 / 组 / 存储后端 / 系统设置 / 统计 / 组织同步)
//
// WebDAV handler 挂载在 cfg.WebDAV.Prefix(默认 /dav)下,内部自行处理认证。
package router

import (
	"net/http"

	"github.com/gin-gonic/gin"

	"scloud/internal/http/handler"
	"scloud/internal/http/middleware"
	"scloud/internal/monitor"
	"scloud/internal/pkg/apipath"
)

// Deps 聚合路由注册所需的全部依赖项。
type Deps struct {
	// Handlers
	AuthHandler          *handler.AuthHandler
	FileHandler          *handler.FileHandler
	UploadHandler        *handler.UploadHandler
	DownloadHandler      *handler.DownloadHandler
	OperationHandler     *handler.OperationHandler
	ShareHandler         *handler.ShareHandler
	FavoriteHandler      *handler.FavoriteHandler
	RecycleHandler       *handler.RecycleHandler
	SearchHandler        *handler.SearchHandler
	PreviewHandler       *handler.PreviewHandler
	AdminHandler         *handler.AdminHandler
	AdminAuthHandler     *handler.AdminAuthHandler
	SecurityLogHandler   *handler.SecurityLogHandler
	SystemHandler        *handler.SystemHandler
	DaemonHandler        *handler.DaemonHandler
	UserAppHandler       *handler.UserAppHandler
	UserProfileHandler   *handler.UserProfileHandler
	ACLHandler           *handler.ACLHandler
	BingWallpaperHandler *handler.BingWallpaperHandler
	OfficeHandler        *handler.OfficeHandler

	// Middleware
	AuthMiddleware *middleware.AuthMiddleware

	// UserRateLimit 每用户限流中间件(认证后生效)。nil 时跳过挂载,
	// 保持"只有每 IP 限流"的旧行为。
	UserRateLimit gin.HandlerFunc

	// DaemonHealth 独立进程(scanner/stats/indexer)健康快照;
	// nil 时 /health 不包含 daemons 字段。
	DaemonHealth func() map[string]monitor.Status

	// CriticalDaemons 关键 daemon 名单:这些 daemon 「已配置但离线」时,
	// 主进程 /health 返回 503(而非恒 200),使容器探活/反代能感知核心依赖失效。
	// 未配置(Enabled=false)的 daemon 不计入,以免未启用 daemon 的部署误报不健康。
	// 空切片 = 沿用旧行为(daemon 为可选组件,不使主进程探活失败)。
	CriticalDaemons []string

	// WebDAV
	WebDAVHandler http.Handler
	WebDAVPrefix  string
}

// evalHealth 根据各 daemon 探活快照与关键 daemon 名单,计算主进程整体探活结果。
//
// 规则:若某个「关键 daemon」已配置(Enabled=true)却离线(Online=false),
// 整体降级为 503(degraded);未配置(Enabled=false)或非关键 daemon 离线不计入,
// 以免未启用 daemon 的部署误报不健康。抽成纯函数以便单测。
func evalHealth(daemons map[string]monitor.Status, critical []string) (httpStatus int, status string, unhealthy []string) {
	status = "ok"
	httpStatus = http.StatusOK
	if len(critical) == 0 {
		return
	}
	critSet := make(map[string]struct{}, len(critical))
	for _, n := range critical {
		critSet[n] = struct{}{}
	}
	for name, st := range daemons {
		if _, ok := critSet[name]; ok && st.Enabled && !st.Online {
			unhealthy = append(unhealthy, name)
		}
	}
	if len(unhealthy) > 0 {
		status = "degraded"
		httpStatus = http.StatusServiceUnavailable
	}
	return
}

// Register 在 gin.Engine 上注册全部 REST 路由与 WebDAV 挂载点。
//
// 路由组:
//   - /api/v1  → public(无需认证的端点)
//   - /api/v1  → authed(RequireAuth 保护)
//   - /api/v1/admin → admin(RequireAuth + RequireAdmin)
//   - /dav      → WebDAV handler(内部自行认证)
func Register(engine *gin.Engine, deps *Deps) {
	// ---- 健康检查 ----
	// status 默认 ok(daemon 为可选组件);但当 CriticalDaemons 中的某个 daemon
	// 「已配置(Enabled=true)却离线(Online=false)」时,整体降级为 503,
	// 让容器探活/反代感知到核心依赖(如 indexer / stats)不可用。
	// daemons 字段始终给出各独立进程的连接状态与原因,便于排障。
	engine.GET("/health", func(c *gin.Context) {
		payload := gin.H{"status": "ok"}
		httpStatus := http.StatusOK
		if deps.DaemonHealth != nil {
			snap := deps.DaemonHealth()
			payload["daemons"] = snap
			hs, st, unhealthy := evalHealth(snap, deps.CriticalDaemons)
			if hs != http.StatusOK {
				payload["status"] = st
				payload["unhealthy"] = unhealthy
				httpStatus = hs
			}
		}
		c.JSON(httpStatus, payload)
	})

	// 前缀取自 apipath.Prefix:service 层拼接对外 URL(如分享链接)引用同一常量,
	// 避免"路由挂在 /api/v1、链接却生成 /s/<token>"这类前后缀漂移。
	api := engine.Group(apipath.Prefix)

	// ========================================================================
	// 1. public 路由(无需认证)
	// ========================================================================
	public := api.Group("")
	{
		// 认证
		public.POST("/auth/login", deps.AuthHandler.Login)
		public.POST("/auth/register", deps.AuthHandler.Register)
		public.POST("/auth/forgot-password", deps.AuthHandler.ForgotPassword)
		public.POST("/auth/reset-password", deps.AuthHandler.ResetPassword)
		public.POST("/auth/refresh", deps.AuthHandler.Refresh)
		public.GET("/auth/oauth/providers", deps.AuthHandler.ListOAuthProviders)
		public.GET("/auth/oauth/:provider", deps.AuthHandler.OAuthAuthorize)
		public.GET("/auth/oauth/:provider/callback", deps.AuthHandler.OAuthCallback)

		// 分享公开访问
		public.GET("/s/:token", deps.ShareHandler.GetShareInfo)
		public.POST("/s/:token/verify", deps.ShareHandler.VerifyShare)
		public.GET("/s/:token/list", deps.ShareHandler.ListShareDir)

		// 分享下载(公开):使用 ShareHandler 版本,支持 verify cookie 免密
		// (download_handler 的旧版只读 query password,且从未走防爆破锁定)。
		public.GET("/s/:token/download", deps.ShareHandler.ShareDownload)

		// Bing 每日壁纸(公开,缓存近 7 天)
		public.GET("/bing/wallpapers", deps.BingWallpaperHandler.GetWallpapers)

		// 公开设置子集(站点品牌/主题/自动锁屏等非敏感字段,无需鉴权)
		public.GET("/settings/public", deps.SystemHandler.GetPublicSettings)

	}

	// ========================================================================
	// 2. authed 路由(需认证)
	// ========================================================================
	authed := api.Group("")
	// 只读应用密码会话:REST 侧同样只允许读方法(与 WebDAV 侧口径一致)。
	authed.Use(deps.AuthMiddleware.RequireAuth(), deps.AuthMiddleware.EnforceAppPasswordScope())
	// 每用户限流:必须在 RequireAuth 之后(需要 userID)。
	if deps.UserRateLimit != nil {
		authed.Use(deps.UserRateLimit)
	}
	{
		// 认证 — 需登录的端点
		authed.POST("/auth/logout", deps.AuthHandler.Logout)
		authed.GET("/auth/me", deps.AuthHandler.GetMe)
		authed.POST("/auth/unlock", deps.AuthHandler.Unlock)
		authed.GET("/auth/session-check", deps.AuthHandler.CheckSession)
		authed.POST("/auth/lock-pin", deps.AuthHandler.SetLockPIN)
		authed.GET("/auth/lock-pin/status", deps.AuthHandler.GetLockPINStatus)
		authed.GET("/auth/app-passwords", deps.AuthHandler.ListAppPasswords)
		authed.POST("/auth/app-passwords", deps.AuthHandler.CreateAppPassword)
		authed.DELETE("/auth/app-passwords/:id", deps.AuthHandler.DeleteAppPassword)
		authed.POST("/auth/oauth/bind", deps.AuthHandler.BindOAuthIdentity)
		authed.DELETE("/auth/oauth/bind/:identityId", deps.AuthHandler.UnbindOAuthIdentity)
		authed.GET("/auth/oauth/identities", deps.AuthHandler.ListOAuthIdentities)

		// 文件浏览
		authed.GET("/files", deps.FileHandler.List)
		authed.GET("/files/recent", deps.FileHandler.Recent)
		authed.GET("/files/meta", deps.FileHandler.Meta)
		authed.GET("/files/tree", deps.FileHandler.Tree)
		authed.GET("/files/properties", deps.FileHandler.Properties)
		authed.POST("/files/mkdir", deps.FileHandler.Mkdir)

		// 媒体访问票据(把凭证放进 URL,供 <audio>/<video>/<img> 直接流式请求)
		authed.GET("/files/media-ticket", deps.AuthHandler.HandleMediaTicket)

		// 文件内容(缩略图 / 文本编辑)
		// 注意:/preview 不在本组注册——它必须额外接受 URL 票据,见下方 MediaAuth。
		authed.GET("/thumbnail", gin.WrapF(deps.PreviewHandler.HandleThumbnail))
		authed.GET("/files/content", gin.WrapF(deps.PreviewHandler.HandleGetContent))
		authed.PUT("/files/content", gin.WrapF(deps.PreviewHandler.HandlePutContent))
		authed.PUT("/files/binary", gin.WrapF(deps.PreviewHandler.HandlePutBinaryContent))

		// office 协作会话(签发协作票据,office 服务凭票据建立 WS 协作房间)
		if deps.OfficeHandler != nil {
			authed.POST("/files/collab-session", deps.OfficeHandler.CollabSession)
		}

		// 下载
		deps.DownloadHandler.RegisterRoutes(authed)

		// 上传
		deps.UploadHandler.RegisterRoutes(authed)

		// 文件操作
		authed.POST("/files/rename", deps.OperationHandler.Rename)
		authed.POST("/files/copy", deps.OperationHandler.Copy)
		authed.POST("/files/move", deps.OperationHandler.Move)
		authed.POST("/files/delete", deps.OperationHandler.Delete)
		authed.POST("/files/zip", deps.OperationHandler.Zip)
		authed.POST("/files/unzip", deps.OperationHandler.Unzip)

		// 版本历史(P1-3):列表与回滚
		authed.GET("/files/versions", deps.OperationHandler.ListVersions)
		authed.POST("/files/versions/restore", deps.OperationHandler.RestoreVersion)

		// 分享管理
		authed.POST("/shares", deps.ShareHandler.CreateShare)
		authed.GET("/shares", deps.ShareHandler.ListShares)
		authed.PATCH("/shares/:id", deps.ShareHandler.UpdateShare)
		authed.DELETE("/shares/:id", deps.ShareHandler.DeleteShare)

		// 收藏
		authed.POST("/favorites", deps.FavoriteHandler.Add)
		authed.GET("/favorites", deps.FavoriteHandler.List)
		authed.DELETE("/favorites", deps.FavoriteHandler.Remove)
		authed.DELETE("/favorites/:nodeId", deps.FavoriteHandler.Remove)

		// 回收站
		authed.GET("/trash", deps.RecycleHandler.List)
		authed.POST("/trash/restore", deps.RecycleHandler.Restore)
		authed.POST("/trash/empty", deps.RecycleHandler.Empty)
		authed.DELETE("/trash/:id", deps.RecycleHandler.Purge)

		// 搜索
		authed.GET("/search", deps.SearchHandler.Search)

		// WebDAV 信息
		authed.GET("/webdav/info", deps.AuthHandler.GetWebDAVInfo)

		// 用户自定义应用
		deps.UserAppHandler.Register(authed)

		// 个人资料与密码自助修改(GET/PATCH /user/profile、POST /user/password)
		if deps.UserProfileHandler != nil {
			deps.UserProfileHandler.Register(authed)
		}

		// ACL 访问控制列表
		// 挂载在 authed 组:目录 owner 可授权自己的文件,无需管理员介入;
		// owner-or-admin 的判定在 service 层完成。
		if deps.ACLHandler != nil {
			deps.ACLHandler.RegisterRoutes(authed)
		}

		// 成员视角的团队空间列表(非管理员可见):仅返回当前用户所属的空间。
		authed.GET("/me/team-spaces", deps.AdminHandler.ListMyTeamSpaces)
	}

	// ========================================================================
	// 2.1 preview(需认证,凭证可来自 Authorization 头或 URL 票据)
	// ========================================================================
	// 单独注册而非放进 authed 组:该组统一挂 RequireAuth(只认请求头),
	// 而 /preview 必须同时接受 ?ticket=,否则 <audio>/<img> 无法流式请求。
	api.GET("/preview", deps.AuthMiddleware.MediaAuth(), gin.WrapF(deps.PreviewHandler.HandlePreview))

	// ========================================================================
	// 2.2 office 内部端点(office 协作服务 ↔ 主后端,X-Office-Secret 鉴权)
	// ========================================================================
	// 不挂 RequireAuth:调用方是 office 服务(无用户凭证),
	// 鉴权由 handler 内部以共享密钥常量时间比较完成。
	// 用途:房间销毁时写 Y.Doc 压缩快照、重建时拉取回填(内容指纹不一致即失效)。
	if deps.OfficeHandler != nil {
		api.GET("/internal/office/snapshot", deps.OfficeHandler.HandleSnapshotGet)
		api.PUT("/internal/office/snapshot", deps.OfficeHandler.HandleSnapshotPut)
		// 协作会话撤销查询:office 每 5s 用当前在线 uid 批量查询,
		// 命中即关闭连接并拒绝重连(B3 即时收权)。
		api.GET("/internal/office/revocations", deps.OfficeHandler.HandleRevocationsGet)
	}

	// ========================================================================
	// 3. admin 路由(需认证 + 管理员)
	// ========================================================================
	admin := api.Group("/admin")
	// RequireRealUser:应用密码是"挂载/同步用的长期凭证",不应具备管理面能力
	// (否则一个只读挂载凭证就能读全站用户、改系统设置)。
	admin.Use(deps.AuthMiddleware.RequireAuth(), deps.AuthMiddleware.RequireRealUser(), deps.AuthMiddleware.RequireAdmin())
	if deps.UserRateLimit != nil {
		admin.Use(deps.UserRateLimit)
	}
	{
		// 用户管理
		admin.GET("/users", deps.AdminHandler.ListUsers)
		admin.POST("/users", deps.AdminHandler.CreateUser)
		admin.PATCH("/users/:id", deps.AdminHandler.UpdateUser)
		admin.DELETE("/users/:id", deps.AdminHandler.FreezeUser)
		admin.POST("/users/:id/restore", deps.AdminHandler.RestoreUser)
		// 登录失败锁定的人工解锁(R8 P2-8:恶意锁定 DoS 的补救通道)
		admin.POST("/users/:id/unlock", deps.AdminHandler.UnlockUserLogin)

		// 用户组管理
		admin.GET("/groups", deps.AdminHandler.ListGroups)
		admin.POST("/groups", deps.AdminHandler.CreateGroup)
		admin.DELETE("/groups/:id", deps.AdminHandler.DeleteGroup)
		admin.GET("/groups/:id/members", deps.AdminHandler.ListGroupMembers)
		admin.POST("/groups/:id/members", deps.AdminHandler.AddUserToGroup)
		admin.DELETE("/groups/:id/members/:userId", deps.AdminHandler.RemoveUserFromGroup)

		// 团队空间管理
		admin.GET("/team-spaces", deps.AdminHandler.ListTeamSpaces)
		admin.POST("/team-spaces", deps.AdminHandler.CreateTeamSpace)
		admin.PATCH("/team-spaces/:id", deps.AdminHandler.UpdateTeamSpace)
		admin.DELETE("/team-spaces/:id", deps.AdminHandler.DeleteTeamSpace)
		admin.GET("/team-spaces/:id/members", deps.AdminHandler.ListTeamSpaceMembers)
		admin.POST("/team-spaces/:id/members", deps.AdminHandler.AddUserToTeamSpace)
		admin.PATCH("/team-spaces/:id/members/:userId", deps.AdminHandler.UpdateTeamSpaceMember)
		admin.DELETE("/team-spaces/:id/members/:userId", deps.AdminHandler.RemoveUserFromTeamSpace)

		// 存储后端管理
		admin.GET("/storage", deps.AdminHandler.ListStorage)
		admin.POST("/storage", deps.AdminHandler.CreateStorage)
		admin.PATCH("/storage/:id", deps.AdminHandler.UpdateStorage)
		admin.DELETE("/storage/:id", deps.AdminHandler.DeleteStorage)

		// 组织同步
		admin.GET("/org-sync/status", deps.AdminHandler.GetOrgSyncStatus)
		admin.POST("/org-sync/run", deps.AdminHandler.RunOrgSync)
		admin.GET("/org-sync/config", deps.AdminHandler.GetOrgSyncConfig)
		admin.PATCH("/org-sync/config", deps.AdminHandler.UpdateOrgSyncConfig)

		// 系统设置
		admin.GET("/system/settings", deps.SystemHandler.GetSettings)
		admin.PATCH("/system/settings", deps.SystemHandler.UpdateSettings)
		admin.GET("/system/settings/schema", deps.SystemHandler.GetSettingsSchema)
		admin.POST("/system/refresh", deps.SystemHandler.RefreshSettings)
		// 手动触发一轮清理(互斥 + 时间预算 + 审计;只有管理员路由组内有此端点)
		admin.POST("/system/cleanup", deps.SystemHandler.TriggerCleanup)

		// 统计
		admin.GET("/stats", deps.SystemHandler.GetStats)
		admin.GET("/stats/system", deps.SystemHandler.GetSystemStats)
		admin.GET("/stats/users", deps.SystemHandler.GetUserStats)
		admin.GET("/stats/storage", deps.SystemHandler.GetStorageStats)
		admin.GET("/stats/filetypes", deps.SystemHandler.GetFileTypeStats)
		admin.GET("/stats/trend", deps.SystemHandler.GetTrendStats)
		admin.GET("/stats/status", deps.SystemHandler.GetStatsStatus)

		// Go 运行时性能信息(内存/GC/协程)
		admin.GET("/runtime", deps.SystemHandler.GetRuntimeStats)

		// 安全日志
		admin.GET("/security-logs", deps.SecurityLogHandler.ListLogs)

		// 全站分享查询与撤销(敏感操作,撤销会写审计日志 share_admin_revoke)
		admin.GET("/shares", deps.ShareHandler.AdminListShares)
		admin.DELETE("/shares/:id", deps.ShareHandler.AdminDeleteShare)
		admin.POST("/shares/batch-revoke", deps.ShareHandler.AdminBatchDeleteShares)

		// 全站回收站(跨用户查看/还原/彻底删除;彻底删除不可逆)
		admin.GET("/recycle", deps.RecycleHandler.AdminList)
		admin.POST("/recycle/restore", deps.RecycleHandler.AdminRestore)
		admin.DELETE("/recycle/:id", deps.RecycleHandler.AdminPurge)

		// 认证提供商管理
		admin.GET("/auth-providers", deps.AdminAuthHandler.ListAuthProviders)
		admin.GET("/auth-providers/db", deps.AdminAuthHandler.ListAuthProvidersDB)
		admin.POST("/auth-providers", deps.AdminAuthHandler.CreateAuthProvider)
		admin.PATCH("/auth-providers/:id", deps.AdminAuthHandler.UpdateAuthProvider)
		admin.DELETE("/auth-providers/:id", deps.AdminAuthHandler.DeleteAuthProvider)
		admin.POST("/auth-providers/:id/test", deps.AdminAuthHandler.TestAuthProvider)

		// 邮件通知配置
		admin.GET("/notification/config", deps.AdminAuthHandler.GetNotificationConfig)
		admin.PATCH("/notification/config", deps.AdminAuthHandler.UpdateNotificationConfig)
		admin.POST("/notification/test", deps.AdminAuthHandler.SendTestEmail)

		// 独立进程(scanner/stats/indexer)状态代理
		admin.GET("/scanner/status", deps.DaemonHandler.GetScannerStatus)
		admin.POST("/scanner/trigger", deps.DaemonHandler.TriggerScanner)
		admin.POST("/scanner/trigger/:name", deps.DaemonHandler.TriggerScannerOne)
		admin.GET("/scanner/config", deps.DaemonHandler.GetScannerConfig)
		admin.POST("/scanner/config", deps.DaemonHandler.ReloadScannerConfig)

		admin.GET("/stats-daemon/status", deps.DaemonHandler.GetStatsStatus)
		admin.POST("/stats-daemon/trigger", deps.DaemonHandler.TriggerStats)
		admin.POST("/stats-daemon/trigger/:name", deps.DaemonHandler.TriggerStatsOne)
		admin.GET("/stats-daemon/config", deps.DaemonHandler.GetStatsConfig)
		admin.POST("/stats-daemon/config", deps.DaemonHandler.ReloadStatsConfig)

		admin.GET("/indexer/status", deps.DaemonHandler.GetIndexerStatus)
		admin.POST("/indexer/reindex", deps.DaemonHandler.Reindex)
		admin.POST("/indexer/search", deps.DaemonHandler.SearchProxy)
	}

	// ========================================================================
	// 4. WebDAV 挂载
	// ========================================================================
	if deps.WebDAVHandler != nil && deps.WebDAVPrefix != "" {
		// 必须显式注册 WebDAV 所需的全部方法。gin 的 engine.Any 只覆盖
		// GET/POST/PUT/DELETE/PATCH/HEAD/OPTIONS,不含 PROPFIND/PROPPATCH/MKCOL/
		// COPY/MOVE/LOCK/UNLOCK,会导致 WebDAV 客户端(资源管理器/rclone 等)无法
		// 列目录与建目录(实测 PROPFIND 返回 404)。这里把 webdav.Handler 直接
		// 以 ServeHTTP 接管所有相关方法,ServeHTTP 内部再按方法分发。
		webdavPath := deps.WebDAVPrefix + "/*path"
		for _, m := range []string{
			http.MethodGet, http.MethodPost, http.MethodPut, http.MethodDelete,
			http.MethodPatch, http.MethodHead, http.MethodOptions,
			"PROPFIND", "PROPPATCH", "MKCOL", "COPY", "MOVE", "LOCK", "UNLOCK",
		} {
			engine.Handle(m, webdavPath, gin.WrapH(deps.WebDAVHandler))
		}
	}
}
