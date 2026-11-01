/**
 * office 协作服务集成 handler。
 *
 * 端点：
 *  1. POST /files/collab-session — 登录态 + 读权限校验后签发协作票据（含角色与席位），
 *     前端据此直连 office 服务。
 *  2. GET/PUT /internal/office/snapshot — office 服务在房间销毁时写入 Y.Doc 压缩快照、
 *     房间重建时拉取回填（X-Office-Secret 鉴权 + 内网来源限制）。
 *
 * 安全模型：
 * - 票据 = base64url(payload) + "." + base64url(HMAC_SHA256(payload, SCLOUD_OFFICE_SECRET))，
 *   与 office 服务（Node）对齐；绑定房间(路径) + 过期，office 本地验证无需回调。
 * - 内部快照端点以 X-Office-Secret 常量时间比较鉴权，且只接受回环/私网来源；
 *   该密钥只从环境变量注入，配置文件值一律忽略。
 * - 快照带内容指纹（sha256，缺省回退 updated_at）：文件内容一变即失效，
 *   避免房间重建时回填陈旧状态（会导致正文翻倍）。
 */
package handler

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"

	"scloud/internal/cache"
	"scloud/internal/config"
	"scloud/internal/http/middleware"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/officedoc"
	"scloud/internal/service"
)

/** 内部共享密钥头（office → 主后端） */
const officeSecretHeader = "X-Office-Secret"

/** 协作票据有效期。
 *
 * 从 2h 收敛到 15min(B3):票据在签发时决定 role,office 侧不做逐条 update 的
 * ACL 复检。缩短 TTL 把「撤权后仍可写」的窗口从 2h 压到 15min;真正的即时
 * 收权由撤销标记 + office 轮询完成(见 HandleRevocationsGet),TTL 只是兜底。
 * 前端 attachTicketRefresh 以 expiresIn-60 为提前量自动适配。
 */
const collabTicketTTL = 15 * time.Minute

/** 协作快照保留时长：房间销毁后的恢复窗口 */
const officeSnapshotTTL = 48 * time.Hour

/** 协作票据声明（与 office/src/ticket.ts 对齐） */
type collabTicketClaims struct {
	Version int    `json:"v"`
	Room    string `json:"room"`
	UID     int64  `json:"uid"`
	// UIDStr 用户 ID 的十进制字符串。雪花 ID(约 9e16)超出 JS Number 安全
	// 整数上限(2^53),office 侧解析 uid(number) 会丢精度,不能用于撤销匹配。
	UIDStr     string `json:"uidStr"`
	Name       string `json:"name"`
	Role       string `json:"role"`
	MaxEditors int64  `json:"maxEditors"`
	Exp        int64  `json:"exp"`
	// Iat 签发时刻(Unix 秒)。撤销标记只拒绝「撤销前签发」的票:
	// 用户被重新授权后重新签出的票不应被旧标记误拒。
	Iat int64  `json:"iat"`
	JTI string `json:"jti"`
}

/** 协作房间快照（存 Redis，房间重建回填用） */
type officeSnapshot struct {
	// Fingerprint 内容指纹：文件内容变化即失效（优先 sha256，缺省回退 updated_at）
	Fingerprint string `json:"fingerprint"`
	// Data 为 base64(Y.encodeStateAsUpdate 字节)
	Data string `json:"data"`
	// Version 单调版本号：由 office 服务在写入时通过 X-Office-Snapshot-Version
	// 带出。房间"销毁写快照"与"重建读快照"是两个可能重叠的异步动作,一次迟到的
	// destroy 可能把旧快照写回、覆盖更新的保存,表现为重建后内容回退。有了版本号,
	// 写入侧可以丢弃比已存版本更旧的写入(条件写),读取侧也能判断新鲜度。
	Version int64 `json:"version,omitempty"`
}

/**
 * 快照版本号请求/响应头（office 服务 ↔ 主后端）。
 *
 * 与 office/src/snapshot.ts 的 X-Office-Snapshot-Version 对齐。
 */
const officeSnapshotVersionHeader = "X-Office-Snapshot-Version"

// OfficeHandler office 协作集成端点。
type OfficeHandler struct {
	files    service.FileNodeService
	perms    service.NodePermissionChecker
	settings service.SettingService
	redis    *cache.Redis
	cfg      config.OfficeConfig
	// 无 Redis 部署时的撤销标记兜底(单实例可用;多实例需 Redis)。
	revokedMu  sync.Mutex
	revokedMem map[int64]int64
}

// NewOfficeHandler 构造 office 协作集成 handler。
func NewOfficeHandler(
	files service.FileNodeService,
	perms service.NodePermissionChecker,
	settings service.SettingService,
	cfg config.OfficeConfig,
	redis *cache.Redis,
) *OfficeHandler {
	return &OfficeHandler{files: files, perms: perms, settings: settings, redis: redis, cfg: cfg}
}

// CollabSession 签发协作会话票据（POST /files/collab-session {path}）。
//
// 校验链：登录 → office 服务已配置 → 文件存在 → 自研文档格式 → 读权限。
// 角色由写权限决定：有写权限 → editor；仅读权限 → viewer（只读进入，不占编辑席位）。
// 席位上限读取动态设置 COLLAB_MAX_EDITORS，随票据下发由 office 服务执行。
func (h *OfficeHandler) CollabSession(c *gin.Context) {
	var req struct {
		Path string `json:"path"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || strings.TrimSpace(req.Path) == "" {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "path 参数缺失"))
		return
	}
	if h.cfg.BaseURL == "" || h.cfg.Secret == "" {
		c.JSON(http.StatusServiceUnavailable, response.Fail(
			response.ErrCodeOfficeNotConfigured, "协作服务未配置"))
		return
	}
	userID := middleware.GetUserID(c)
	if userID == 0 {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeUnauthorized, "未登录"))
		return
	}

	ctx := c.Request.Context()
	node, err := h.files.GetNodeByPath(ctx, req.Path)
	if err != nil {
		response.RespondError(c, err)
		return
	}
	if node.IsDir {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "目录无法协作编辑"))
		return
	}
	// 先校验权限,再校验类型。
	//
	// 顺序很重要:旧实现先判 isCollabExt 再判权限,于是对"他人的 .txt"返回的是
	// "该文件类型不支持协作编辑"而不是"无权限" —— 等于在鉴权之前就把
	// "该路径存在、且是某种不被协作支持的格式"这一事实透露给了无权访问者。
	// 虽然两条文案都不含敏感内容,但这属于"先泄露资源属性、后校验权限"的
	// 反模式,应统一为权限优先。
	if err := h.perms.Check(ctx, userID, node, service.PermRead); err != nil {
		response.RespondError(c, err)
		return
	}

	// 只有自研文档格式支持协作：否则任意文件（txt/pdf/zip…）都能开一个
	// Y.Doc 房间，既无意义又白占服务端内存。
	if node.Ext == nil || !isCollabExt(*node.Ext) {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "该文件类型不支持协作编辑"))
		return
	}
	role := "editor"
	if err := h.perms.Check(ctx, userID, node, service.PermWrite); err != nil {
		role = "viewer"
	}

	maxEditors := h.settings.GetInt("COLLAB_MAX_EDITORS", 8)
	if maxEditors < 0 {
		maxEditors = 0 // 0 = 不限制（与文档 office-suite.md 一致，由 office 端解释）
	}
	ticket, expiresIn, err := h.signTicket(req.Path, userID, maxEditors, role)
	if err != nil {
		response.RespondError(c, err)
		return
	}
	// 前端 y-websocket 会把地址拼成 <wsUrl>/<room>，而 office 只接受
	// /collab/<room>（见 office/src/main.ts 的升级正则）→ 这里统一下发
	// 带 /collab 前缀、且去掉尾斜杠的地址，避免配成 "http://host:8200" 时
	// 所有升级请求都 404 而表现为"协作不可用"
	wsURL := strings.TrimRight(h.cfg.BaseURL, "/")
	if !strings.HasSuffix(wsURL, "/collab") {
		wsURL += "/collab"
	}
	c.JSON(http.StatusOK, response.OK(gin.H{
		"ticket":     ticket,
		"wsUrl":      wsURL,
		"role":       role,
		"maxEditors": maxEditors,
		"expiresIn":  expiresIn,
	}))
}

// isCollabExt 判断是否支持协作编辑的自研文档格式。
//
// 实现收敛到 pkg/officedoc：与 /files/binary 的覆写准入共用同一份扩展名定义，
// 避免"三份口径各自为政"（协作准入 / 二进制覆写准入 / 版本保存）。
//
// 必须归一化前导点：上传时 ext 取自 path.Ext(name)（upload_service.go:mimeAndExt），
// 落库形如 ".swd"；其他消费方（preview_service 的 extOfNode）也都先 TrimPrefix。
// 漏掉这一步会让白名单永远不命中 —— 表现为"协作票据一律签不出来、前端静默
// 回退单机"，且不产生任何错误日志。
func isCollabExt(ext string) bool {
	return officedoc.IsOfficeExt(ext)
}

// signTicket 生成 HMAC 票据（格式与 office/src/ticket.ts 对齐）。
func (h *OfficeHandler) signTicket(path string, userID, maxEditors int64, role string) (string, int64, error) {
	jti := make([]byte, 12)
	if _, err := rand.Read(jti); err != nil {
		return "", 0, response.NewApiError(response.ErrCodeDatabaseError, "票据生成失败")
	}
	expiresIn := int64(collabTicketTTL.Seconds())
	claims := collabTicketClaims{
		Version:    1,
		Room:       path,
		UID:        userID,
		UIDStr:     strconv.FormatInt(userID, 10),
		Name:       "",
		Role:       role,
		MaxEditors: maxEditors,
		Iat:        time.Now().Unix(),
		Exp:        time.Now().Add(collabTicketTTL).Unix(),
		JTI:        fmt.Sprintf("%x", jti),
	}
	payload, err := json.Marshal(claims)
	if err != nil {
		return "", 0, response.NewApiError(response.ErrCodeDatabaseError, "票据生成失败")
	}
	payloadB64 := base64.RawURLEncoding.EncodeToString(payload)
	mac := hmac.New(sha256.New, []byte(h.cfg.Secret))
	mac.Write([]byte(payloadB64))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return payloadB64 + "." + sig, expiresIn, nil
}

// ============================================================================
// 内部快照端点（office 服务 ↔ 主后端，X-Office-Secret 鉴权）
// ============================================================================

// snapshotFingerprint 计算文件内容指纹：优先 sha256，缺省回退 updated_at。
func snapshotFingerprint(node *models.Node) string {
	if node.SHA256 != nil && *node.SHA256 != "" {
		return "sha256:" + *node.SHA256
	}
	return fmt.Sprintf("mtime:%d", node.UpdatedAt.UnixNano())
}

// HandleSnapshotPut 保存房间快照（PUT /internal/office/snapshot?path=…，body = Yjs update 字节）。
func (h *OfficeHandler) HandleSnapshotPut(c *gin.Context) {
	if !h.authorizeInternal(c) {
		return
	}
	path := c.Query("path")
	if path == "" {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "path 参数缺失"))
		return
	}
	if h.redis == nil {
		// Redis 是核心依赖，正常不会为空；防御性兜底
		c.JSON(http.StatusInternalServerError, response.Fail(response.ErrCodeDatabaseError, "快照存储不可用"))
		return
	}
	data, err := io.ReadAll(io.LimitReader(c.Request.Body, service.MaxBinarySize+1))
	if err != nil {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "读取请求体失败"))
		return
	}
	if int64(len(data)) > service.MaxBinarySize {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeFileTooLarge, "快照过大"))
		return
	}

	ctx := c.Request.Context()
	node, err := h.files.GetNodeByPath(ctx, path)
	if err != nil {
		response.RespondError(c, err)
		return
	}
	if node.IsDir {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "path 不是文件"))
		return
	}

	key := cache.OfficeSnapshotKey(path)

	// 定序信息缺失(版本头缺失或非法)时无法判断新旧,放行等于让这次无版本
	// 写入覆盖更新的快照 —— 正是版本机制要防的"重建后内容回退",故直接拒绝。
	// office 侧 saveSnapshot 每次都带版本头(见 snapshot.ts),不存在兼容问题。
	incoming := parseSnapshotVersion(c.GetHeader(officeSnapshotVersionHeader))
	if incoming <= 0 {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamInvalid, "缺少或非法的快照版本头"))
		return
	}

	snap := officeSnapshot{
		Fingerprint: snapshotFingerprint(node),
		Data:        base64.StdEncoding.EncodeToString(data),
		Version:     incoming,
	}
	// 条件写(put-if-newer):比较与写入由服务端单条 Lua 原子完成。
	//
	// 为什么不能"先读后写":竞态场景是房间 A 销毁时以 v3 写、同时房间 A 被
	// 重建并以 v4 保存,两个 PUT 并发。先 GET 再 SET 时两者可能都读到旧版本号
	// 并都通过检查,后到达的 v3 仍会覆盖 v4,重建后的内容回退到旧版本 ——
	// 读后写在并发下防不住这个场景,只有服务端原子比较可以。
	stored, err := h.redis.SetJSONIfVersionAtLeast(ctx, key, snap, officeSnapshotTTL, incoming)
	if err != nil {
		response.RespondError(c, err)
		return
	}
	if !stored {
		c.JSON(http.StatusOK, response.OK(gin.H{"stored": false, "reason": "stale version"}))
		return
	}
	c.JSON(http.StatusOK, response.OK(gin.H{"stored": true, "version": incoming}))
}

// parseSnapshotVersion 解析版本号请求头;缺失或非法时返回 0(视为"无版本")。
func parseSnapshotVersion(raw string) int64 {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return 0
	}
	v, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || v < 0 {
		return 0
	}
	return v
}

// HandleSnapshotGet 拉取房间快照（GET /internal/office/snapshot?path=…）。
// 快照内容指纹与当前文件不一致（文件已变）时视为失效并删除，返回 404。
func (h *OfficeHandler) HandleSnapshotGet(c *gin.Context) {
	if !h.authorizeInternal(c) {
		return
	}
	path := c.Query("path")
	if path == "" {
		c.JSON(http.StatusBadRequest, response.Fail(response.ErrCodeParamMissing, "path 参数缺失"))
		return
	}
	if h.redis == nil {
		c.JSON(http.StatusNotFound, response.Fail(response.ErrCodeNotFound, "无可用快照"))
		return
	}

	ctx := c.Request.Context()
	key := cache.OfficeSnapshotKey(path)
	var snap officeSnapshot
	if err := h.redis.GetJSON(ctx, key, &snap); err != nil {
		// 无快照 / 已过期 / Redis 异常 → 一律 404，office 端回退空房间由客户端播种
		c.JSON(http.StatusNotFound, response.Fail(response.ErrCodeNotFound, "无可用快照"))
		return
	}
	node, err := h.files.GetNodeByPath(ctx, path)
	if err != nil {
		response.RespondError(c, err)
		return
	}
	if snapshotFingerprint(node) != snap.Fingerprint {
		// 文件内容已变：快照陈旧，删除避免下次仍读到
		_, _ = h.redis.Del(ctx, key)
		c.JSON(http.StatusNotFound, response.Fail(response.ErrCodeNotFound, "快照已失效"))
		return
	}
	// 回传版本号,供 office 侧判断快照新鲜度(见 snapshot.ts 的 isSnapshotFresh)。
	if snap.Version > 0 {
		c.Header(officeSnapshotVersionHeader, strconv.FormatInt(snap.Version, 10))
	}
	raw, err := base64.StdEncoding.DecodeString(snap.Data)
	if err != nil {
		_, _ = h.redis.Del(ctx, key)
		c.JSON(http.StatusInternalServerError, response.Fail(response.ErrCodeDatabaseError, "快照损坏"))
		return
	}
	c.Data(http.StatusOK, "application/octet-stream", raw)
}

// ============================================================================
// 内部端点鉴权（来源限制 + 共享密钥）
// ============================================================================

// checkSecret 内部端点鉴权：X-Office-Secret 与配置一致（常量时间比较）。
//
// 安全前提：共享密钥必须已配置。否则 got/want 都是空串，
// len("")==len("") 且 ConstantTimeCompare 返回 1 → 端点会完全放行。
func (h *OfficeHandler) checkSecret(c *gin.Context) bool {
	want := h.cfg.Secret
	if want == "" {
		c.JSON(http.StatusServiceUnavailable, response.Fail(response.ErrCodeOfficeNotConfigured, "office 协作服务未配置"))
		return false
	}
	got := c.GetHeader(officeSecretHeader)
	ok := len(got) == len(want) &&
		subtle.ConstantTimeCompare([]byte(got), []byte(want)) == 1
	if !ok {
		c.JSON(http.StatusUnauthorized, response.Fail(response.ErrCodeOfficeAuthFailed, "内部鉴权失败"))
	}
	return ok
}

// allowedInternalClient 内部端点只接受回环/私网来源。
// 内部端点与用户 API 共用一个监听端口，若不加来源限制，共享密钥就成了
// 公网可无限尝试的凭据（且失败无锁定）。
func allowedInternalClient(c *gin.Context) bool {
	ip := net.ParseIP(c.ClientIP())
	if ip == nil {
		return false
	}
	return ip.IsLoopback() || ip.IsPrivate()
}

// authorizeInternal 内部端点完整鉴权：来源限制 + 共享密钥。
func (h *OfficeHandler) authorizeInternal(c *gin.Context) bool {
	if !allowedInternalClient(c) {
		c.JSON(http.StatusForbidden, response.Fail(response.ErrCodeOfficeAuthFailed, "内部端点仅限内网访问"))
		return false
	}
	return h.checkSecret(c)
}

// ============================================================================
// 协作会话撤销（office 定时轮询）
// ============================================================================

// RecordRevocation 记录用户的协作会话撤销时刻。
//
// office 每 5s 用当前在线 uid 批量查询该标记,命中即关闭连接并以 4403 拒绝重连,
// 从而把「撤权后仍可写」从票据剩余 TTL 缩短到秒级。Redis 不可用时回退进程内
// map(单实例可用),标记 TTL 与协作票据一致。
func (h *OfficeHandler) RecordRevocation(ctx context.Context, userID int64) {
	if userID <= 0 {
		return
	}
	now := time.Now().UnixMilli()
	h.revokedMu.Lock()
	if h.revokedMem == nil {
		h.revokedMem = make(map[int64]int64)
	}
	// 顺带清理过期条目:条目数与"被撤销的用户数"同阶,遍历成本可忽略。
	ttlMs := collabTicketTTL.Milliseconds()
	for id, at := range h.revokedMem {
		if now-at > ttlMs {
			delete(h.revokedMem, id)
		}
	}
	h.revokedMem[userID] = now
	h.revokedMu.Unlock()

	if h.redis != nil {
		_ = h.redis.Set(ctx, cache.OfficeRevokeKey(userID),
			strconv.FormatInt(now, 10), collabTicketTTL)
	}
}

// HandleRevocationsGet 批量查询撤销标记（GET /internal/office/revocations?uids=1,2）。
//
// 只返回命中的 uid;uid 以字符串传输,避免雪花 ID 在 office(JS)侧丢精度。
// office 侧据此关闭该用户连接,并把 uid 记入本地拒绝集合直到 ttlMs 之后。
func (h *OfficeHandler) HandleRevocationsGet(c *gin.Context) {
	if !h.authorizeInternal(c) {
		return
	}
	type revokedItem struct {
		UserID string `json:"userId"`
		At     int64  `json:"at"`
	}
	raw := strings.TrimSpace(c.Query("uids"))
	items := make([]revokedItem, 0, 8)
	seen := make(map[int64]bool, 8)
	for _, part := range strings.Split(raw, ",") {
		if len(items) >= 200 {
			break
		}
		uid, err := strconv.ParseInt(strings.TrimSpace(part), 10, 64)
		if err != nil || uid <= 0 || seen[uid] {
			continue
		}
		seen[uid] = true
		at := int64(0)
		if h.redis != nil {
			if v, gerr := h.redis.Get(c.Request.Context(), cache.OfficeRevokeKey(uid)); gerr == nil {
				at, _ = strconv.ParseInt(v, 10, 64)
			}
		}
		if at == 0 {
			h.revokedMu.Lock()
			at = h.revokedMem[uid]
			h.revokedMu.Unlock()
		}
		if at > 0 {
			items = append(items, revokedItem{
				UserID: strconv.FormatInt(uid, 10),
				At:     at,
			})
		}
	}
	c.JSON(http.StatusOK, response.OK(gin.H{
		"revoked": items,
		"now":     time.Now().UnixMilli(),
		"ttlMs":   collabTicketTTL.Milliseconds(),
	}))
}
