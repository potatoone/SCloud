// Package service 的分享模块业务逻辑。
//
// share_service.go 实现:
//   - Create: 创建分享(随机 token / 可选密码 bcrypt / 有效期 / 下载次数限制)
//   - VerifyAndGet: 校验 token + 密码 + 过期 + 下载次数(实现 ShareAccessor 接口)
//   - RecordDownload: downloads++ 并记录 sc_share_visits(实现 ShareAccessor 接口)
//   - GetShareInfo: 公开访问,返回分享元信息 + 是否需密码
//   - Verify: 提交密码校验,成功后下发短期访问 cookie session
//   - ListSharedDir: 浏览分享目录(限制在分享节点子树内)
//   - ListMine / Update / Delete: 管理接口
//
// 跨模块调用只走 file_service / permission_service 接口。
package service

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/crypto/bcrypt"
	"gorm.io/gorm"

	"go.uber.org/zap"
	"scloud/internal/cache"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/apipath"
	"scloud/internal/pkg/id"
	"scloud/internal/pkg/logger"
	pkgpath "scloud/internal/pkg/path"
	usernameutil "scloud/internal/pkg/username"
	"scloud/internal/repository"
)

// ============================================================================
// 常量
// ============================================================================

// shareTokenBytes 分享 token 的随机字节数(32 字节 → base64url 约 43 字符)。
const shareTokenBytes = 32

// shareSessionTTL 分享密码校验后的免密访问 cookie 有效期。
const shareSessionTTL = 30 * time.Minute

// shareSessionPrefix Redis 中分享会话 key 的前缀。
const shareSessionPrefix = "scloud:share:session"

// maxShareRemarkLen 分享备注的最大长度(字符数,非字节数 —— 中文备注按字计数)。
// 与 request 层 binding 的 max=100 及迁移中的列宽保持一致,三处必须同改。
const maxShareRemarkLen = 100

// ============================================================================
// 请求/响应结构
// ============================================================================

// ShareCreateReq 创建分享请求参数。
type ShareCreateReq struct {
	Path         string     // 分享的文件/目录路径
	Remark       string     // 分享备注(必填,用于辨识"这条链接给谁、为何发")
	Password     string     // 访问密码(空=免密)
	ExpireAt     *time.Time // 过期时间(nil=永久)
	MaxDownloads *int32     // 最大下载次数(nil=不限)
}

// ShareUpdateReq 更新分享请求参数(PATCH 语义,仅更新非 nil 字段)。
type ShareUpdateReq struct {
	Remark       *string    // 新备注(不允许清空,备注为必填项)
	Password     *string    // 新密码(空字符串=取消密码保护)
	ExpireAt     *time.Time // 新过期时间
	MaxDownloads *int32     // 新下载限额
}

// ShareCreateResult 创建分享结果。
type ShareCreateResult struct {
	ID          int64
	Token       string
	URL         string
	HasPassword bool
}

// ShareInfoResult 分享元信息(公开访问)。
type ShareInfoResult struct {
	Name         string
	IsDir        bool
	NeedPassword bool
	ExpireAt     *time.Time
}

// ShareListItem 分享列表项。
type ShareListItem struct {
	Share    *models.Share
	NodeName string // 分享节点的名称
	NodePath string // 分享节点的路径
	// OwnerID / OwnerName 仅管理端全站列表使用:用户侧列表里属主恒为自己。
	// OwnerName 在属主已注销等解析失败场景下为空串。
	OwnerID   int64
	OwnerName string
}

// ============================================================================
// ShareService — 分享服务
// ============================================================================

// ShareService 实现分享模块的全部业务逻辑,同时实现 ShareAccessor 接口
// 供 DownloadService 通过依赖注入调用。
type ShareService struct {
	shareRepo repository.ShareRepository
	// nodeRepo 复用 favorite_service.go 中同包声明的 nodeBatchRepo 接口
	// (标准 CRUD + 批量 ID 查询,消除分享列表逐条 FindByID 的 N+1)。
	nodeRepo nodeBatchRepo
	// userRepo 用于把分享属主 ID 解析成用户名(管理端全站列表的"按分享人"展示)。
	// 可为 nil:为 nil 时 OwnerName 留空,不影响其余功能。
	userRepo  repository.UserRepository
	permSvc   *PermissionService
	fileSvc   *FileService
	redis     *cache.Redis // 可为 nil(无缓存模式)
	publicURL string       // 对外公开 URL,如 https://cloud.example.com
}

// NewShareService 创建分享服务实例。
//
// 参数:
//   - shareRepo: 分享仓储
//   - nodeRepo: 节点仓储(查询分享节点元信息)
//   - permSvc: 权限服务(创建时校验 PermShare)
//   - fileSvc: 文件服务(浏览分享目录时复用)
//   - redis: Redis 客户端(可为 nil,降级为无 session cookie 模式)
//   - publicURL: 对外公开 URL,用于拼接分享链接
func NewShareService(
	shareRepo repository.ShareRepository,
	nodeRepo nodeBatchRepo,
	userRepo repository.UserRepository,
	permSvc *PermissionService,
	fileSvc *FileService,
	redis *cache.Redis,
	publicURL string,
) *ShareService {
	return &ShareService{
		shareRepo: shareRepo,
		nodeRepo:  nodeRepo,
		userRepo:  userRepo,
		permSvc:   permSvc,
		fileSvc:   fileSvc,
		redis:     redis,
		publicURL: publicURL,
	}
}

// ============================================================================
// Create — 创建分享
// ============================================================================

// Create 创建分享链接。
//
// 逻辑:
//  1. 权限校验 PermShare
//  2. 取 node,记录 is_dir
//  3. 生成 token: 32 字节 crypto/rand → base64url
//  4. 可选密码: bcrypt 哈希
//  5. 设置 expire_at、max_downloads
//  6. share_repo.Create
//  7. 返回完整 URL = PublicURL + apipath.Prefix + "/s/" + token
func (s *ShareService) Create(ctx context.Context, user *UserContext, req ShareCreateReq) (*ShareCreateResult, error) {
	// 规范化路径
	sharePath := pkgpath.Normalize(req.Path)

	// 备注必填:分享链接一旦发出就独立于 ACL 权限体系(改权限不会让它失效),
	// 因此"链接管理"是唯一的失效手段,而备注是用户辨认"这条链接给谁、为何发"
	// 的唯一线索。缺失备注的链接在列表里只剩文件名与过期时间,时间一长无从判断
	// 该撤销哪一条。
	remark := strings.TrimSpace(req.Remark)
	if remark == "" {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "分享备注不能为空")
	}
	// 按字符(而非字节)计数,中文备注不会被误判超长;rune 上限与 request 层
	// binding 的 max=100 及迁移列宽保持一致。
	if utf8.RuneCountInString(remark) > maxShareRemarkLen {
		return nil, response.NewApiError(response.ErrCodeParamInvalid,
			fmt.Sprintf("分享备注不能超过 %d 个字符", maxShareRemarkLen))
	}

	// 校验 MaxDownloads:负值拒绝;0 归一化为 nil(不限)
	if req.MaxDownloads != nil && *req.MaxDownloads < 0 {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "maxDownloads 不能为负数")
	}
	maxDownloads := normalizeMaxDownloads(req.MaxDownloads)

	// 权限校验:需要 Share + Download 权限。
	// 分享通道下载时不逐节点校验 ACL(见 download_service),因此创建分享前
	// 必须确认分享者本人能取走内容:否则仅被授予 Share 位的用户可创建公开
	// 链接,把自己无权读取的目录内容分发出去(Share 位被隐式放大为下载权)。
	// Download 覆盖"读取内容"语义,与 Copy/Move 的口径一致。
	if err := s.permSvc.Check(ctx, user, sharePath, PermShare|PermDownload); err != nil {
		return nil, err
	}

	// 查找节点
	node, err := s.nodeRepo.FindByPath(ctx, sharePath)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrNotFound
		}
		return nil, fmt.Errorf("share: Create find node: %w", err)
	}

	// 团队空间边界:空间内节点不得被普通成员对外生成公开链接(链接可越过
	// 成员名单被空间外任何人访问)。admin 与空间属主不受此限(节点属主也不行
	// —— 公开链接对所有人开放,属主本人发出同样越界)。
	if err := s.permSvc.CheckTeamSpaceContentBoundary(ctx, user, sharePath, "", node.OwnerID, TeamSpaceOpShare); err != nil {
		return nil, err
	}

	// 生成 token: 32 字节 crypto/rand → base64url
	token, err := generateShareToken()
	if err != nil {
		return nil, fmt.Errorf("share: generate token: %w", err)
	}

	// 可选密码: bcrypt 哈希
	var passwordHash *string
	if req.Password != "" {
		hash, err := bcrypt.GenerateFromPassword([]byte(req.Password), bcrypt.DefaultCost)
		if err != nil {
			return nil, fmt.Errorf("share: bcrypt password: %w", err)
		}
		h := string(hash)
		passwordHash = &h
	}

	// 创建分享记录
	share := &models.Share{
		NodeID:       node.ID,
		OwnerID:      user.UserID,
		Token:        token,
		Remark:       remark,
		Password:     passwordHash,
		ExpireAt:     req.ExpireAt,
		MaxDownloads: maxDownloads,
		IsDir:        &node.IsDir,
	}

	if err := s.shareRepo.Create(ctx, share); err != nil {
		return nil, fmt.Errorf("share: Create repo: %w", err)
	}

	// 拼接完整 URL。
	// 必须带上 apipath.Prefix:公开分享端点注册在 /api/v1/s/:token 下,
	// 少了前缀生成的链接会直接 404(用户复制即失效)。
	url := s.publicURL + apipath.Join("/s/", token)

	return &ShareCreateResult{
		ID:          share.ID,
		Token:       token,
		URL:         url,
		HasPassword: passwordHash != nil,
	}, nil
}

// ============================================================================
// VerifyAndGet — 校验访问(实现 ShareAccessor 接口)
// ============================================================================

// VerifyAndGet 校验 token / 密码 / 过期 / 下载次数,返回分享记录。
// password 参数可以是:
//   - 实际访问密码(首次验证)
//   - 已验证的 session token(后续免密,存储在 Redis 中)
//   - 空字符串(免密分享)
//
// clientIP 用于分享密码的失败锁定:list/download 同样接受裸密码,
// 若不计失败次数,匿名者即可绕过 /verify 的锁定在线穷举分享密码。
func (s *ShareService) VerifyAndGet(ctx context.Context, token, password, clientIP string) (*models.Share, error) {
	// 查找分享
	share, err := s.shareRepo.FindByToken(ctx, token)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrNotFound
		}
		return nil, fmt.Errorf("share: VerifyAndGet find: %w", err)
	}

	// 校验过期
	if share.ExpireAt != nil && share.ExpireAt.Before(time.Now()) {
		return nil, response.NewApiError(response.ErrCodeShareExpired, "分享已过期")
	}

	// 校验下载次数
	if share.MaxDownloads != nil && share.Downloads >= *share.MaxDownloads {
		return nil, response.NewApiError(response.ErrCodeShareExhausted, "分享下载次数已用尽")
	}

	// 密码校验
	if share.Password != nil && *share.Password != "" {
		if password == "" {
			return nil, response.NewApiError(response.ErrCodeShareNeedPass, "分享需要密码")
		}

		// 优先检查是否为已验证的 session token(Redis)
		if s.redis != nil && s.isValidSession(ctx, token, password) {
			return share, nil
		}

		// 未通过 session 校验 → 落回密码比对:与 /verify 共用同一套
		// 双层防爆破计数(单 IP 5 次 / 全局 100 次),避免绕过锁定在线穷举。
		if s.sharePassLocked(ctx, token, clientIP) {
			return nil, response.NewApiError(response.ErrCodeTooManyRequests, "尝试次数过多,请 15 分钟后再试")
		}
		if err := bcrypt.CompareHashAndPassword([]byte(*share.Password), []byte(password)); err != nil {
			s.recordSharePassFailure(ctx, token, clientIP)
			return nil, response.NewApiError(response.ErrCodeSharePassWrong, "分享密码错误")
		}
		s.clearSharePassFailures(ctx, token, clientIP)
	}

	return share, nil
}

// ============================================================================
// RecordDownload — 记录下载(实现 ShareAccessor 接口)
// ============================================================================

// RecordDownload 递增 downloads 计数并写入 sc_share_visits 访问记录。
//
// 安全修复:递增改为原子条件更新
// (UPDATE ... SET downloads = downloads + 1 WHERE downloads < max_downloads),
// 根据 RowsAffected 判断是否超出限额,替换原来的"读-判断-后加"竞争窗口。
func (s *ShareService) RecordDownload(ctx context.Context, shareID int64, ip, ua string) error {
	// 原子条件递增下载次数
	allowed, err := s.shareRepo.IncrementDownloadsIfAllowed(ctx, shareID)
	if err != nil {
		return fmt.Errorf("share: RecordDownload increment: %w", err)
	}
	if !allowed {
		return response.NewApiError(response.ErrCodeShareExhausted, "分享下载次数已用尽")
	}

	// 写入访问记录
	var ipPtr, uaPtr *string
	if ip != "" {
		ipPtr = &ip
	}
	if ua != "" {
		uaPtr = &ua
	}
	visit := &models.ShareVisit{
		ShareID: shareID,
		IP:      ipPtr,
		UA:      uaPtr,
	}
	if err := s.shareRepo.CreateVisit(ctx, visit); err != nil {
		logger.Warn("share: RecordDownload create visit failed",
			zap.Int64("share_id", shareID),
			zap.Error(err))
	}

	return nil
}

// ============================================================================
// GetShareInfo — 公开访问,返回分享元信息
// ============================================================================

// GetShareInfo 返回分享的公开元信息(名称、是否目录、需密码、过期时间)。
// 不校验密码,仅用于前端展示分享页面前的信息获取。
func (s *ShareService) GetShareInfo(ctx context.Context, token string) (*ShareInfoResult, error) {
	share, err := s.shareRepo.FindByToken(ctx, token)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrNotFound
		}
		return nil, fmt.Errorf("share: GetShareInfo find: %w", err)
	}

	// 校验过期
	if share.ExpireAt != nil && share.ExpireAt.Before(time.Now()) {
		return nil, response.NewApiError(response.ErrCodeShareExpired, "分享已过期")
	}

	// 查找节点获取名称
	node, err := s.nodeRepo.FindByID(ctx, share.NodeID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrNotFound
		}
		return nil, fmt.Errorf("share: GetShareInfo find node: %w", err)
	}

	needPassword := share.Password != nil && *share.Password != ""

	return &ShareInfoResult{
		Name:         node.Name,
		IsDir:        node.IsDir,
		NeedPassword: needPassword,
		ExpireAt:     share.ExpireAt,
	}, nil
}

// ============================================================================
// Verify — 提交密码校验,返回 session token 供 cookie 使用
// ============================================================================

// Verify 校验分享密码,成功后生成一个短期 session token 存入 Redis,
// 供后续 list/download 免密访问。无密码分享直接返回空 session。
//
// clientIP 用于防爆破锁定:分享密码是公开匿名端点上的 bcrypt 校验,
// 是整个系统唯一没有登录态保护的在线穷举面,必须与登录/PIN 同等强度
// 地接入失败锁定(同一 token+IP 失败 5 次锁定 15 分钟)。
func (s *ShareService) Verify(ctx context.Context, token, password, clientIP string) (string, error) {
	share, err := s.shareRepo.FindByToken(ctx, token)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return "", response.ErrNotFound
		}
		return "", fmt.Errorf("share: Verify find: %w", err)
	}

	// 校验过期
	if share.ExpireAt != nil && share.ExpireAt.Before(time.Now()) {
		return "", response.NewApiError(response.ErrCodeShareExpired, "分享已过期")
	}

	// 无密码分享,直接放行
	if share.Password == nil || *share.Password == "" {
		return "", nil
	}

	// 防爆破:双层计数(单 IP 5 次 / 全局 100 次)任一达到上限即锁定。
	// 用 429(而不是 400)返回:锁定是频率限制结果,客户端应据此退避,
	// 而不是当成"参数填错了"立刻重试。
	if s.sharePassLocked(ctx, token, clientIP) {
		return "", response.NewApiError(response.ErrCodeTooManyRequests, "尝试次数过多,请 15 分钟后再试")
	}

	// 校验密码
	if password == "" {
		return "", response.NewApiError(response.ErrCodeShareNeedPass, "分享需要密码")
	}
	if err := bcrypt.CompareHashAndPassword([]byte(*share.Password), []byte(password)); err != nil {
		s.recordSharePassFailure(ctx, token, clientIP)
		return "", response.NewApiError(response.ErrCodeSharePassWrong, "分享密码错误")
	}
	s.clearSharePassFailures(ctx, token, clientIP)

	// 生成 session token 存入 Redis
	if s.redis != nil {
		session, err := generateShareToken()
		if err != nil {
			return "", fmt.Errorf("share: Verify generate session: %w", err)
		}
		key := shareSessionKey(session)
		if err := s.redis.Set(ctx, key, token, shareSessionTTL); err != nil {
			logger.Warn("share: Verify set session failed", zap.Error(err))
			// session 写入失败不阻塞流程,后续请求需重新验证密码
			return "", nil
		}
		// 维护 token → session 反向索引,使撤销分享时无需对全部会话 SCAN。
		// 索引与 session 共享生命周期(同样设 TTL),旧版本创建的会话无索引时由撤销逻辑兜底 SCAN。
		client := s.redis.Client()
		if err := client.SAdd(ctx, shareTokenIndexKey(token), key).Err(); err != nil {
			logger.Warn("share: index session failed", zap.Error(err))
		}
		if err := client.Expire(ctx, shareTokenIndexKey(token), shareSessionTTL).Err(); err != nil {
			logger.Warn("share: index expire failed", zap.Error(err))
		}
		return session, nil
	}

	// 无 Redis 模式:不生成 session,后续请求需每次提供密码
	return "", nil
}

// ============================================================================
// ListSharedDir — 浏览分享目录
// ============================================================================

// ListSharedDir 浏览分享目录的子内容。
//
// 逻辑:
//  1. 校验访问(session/password)
//  2. 限制 path 必须在分享节点子树内(防穿越到上级)
//  3. 复用 file_service.List,以分享节点为根
func (s *ShareService) ListSharedDir(ctx context.Context, token, passwordOrSession, subPath, clientIP string, opts repository.ListOptions) (*ListResult, error) {
	// 校验访问(clientIP 参与分享密码的失败锁定)
	share, err := s.VerifyAndGet(ctx, token, passwordOrSession, clientIP)
	if err != nil {
		return nil, err
	}

	// 查找分享根节点
	rootNode, err := s.nodeRepo.FindByID(ctx, share.NodeID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrNotFound
		}
		return nil, fmt.Errorf("share: ListSharedDir find root: %w", err)
	}

	// 构造目标路径:分享根路径 + 子路径(路径解析与越界校验见 resolveShareSubPath)
	targetPath, err := resolveShareSubPath(rootNode.Path, subPath)
	if err != nil {
		return nil, err
	}

	// 使用分享者的身份列出目录:role 取真实值 —— 与下载链路的 permChecker
	// (FindByID 回查)口径一致,否则 admin 分享"他人文件"时,列表按 user 走 ACL
	// 可能为空,而下载却按 admin 全权限放行,出现列表/下载不一致。
	shareRole := "user"
	if s.userRepo != nil {
		if u, uerr := s.userRepo.FindByID(ctx, share.OwnerID); uerr == nil && u != nil {
			shareRole = u.Role
		}
	}
	shareUser := &UserContext{
		UserID: share.OwnerID,
		Role:   shareRole,
	}

	// 复用 file_service.List
	result, err := s.fileSvc.List(ctx, shareUser, targetPath, opts)
	if err != nil {
		return nil, err
	}

	// 访客视角权限遮蔽:分享通道的写/删/移动另有鉴权且已被拒绝,
	// 不应把"分享者本人"的权限掩码(通常 63)回传给匿名访客,
	// 否则前端会据此渲染编辑/删除入口,造成可操作的错觉。
	for i := range result.Items {
		result.Items[i].Perms = PermRead | PermDownload
		// 路径改写为"相对分享根":本端点匿名可访问,直接下发绝对路径等于
		// 把服务器内部目录结构(含分享者的家目录名)泄露给任何拿到链接的人。
		// 相对路径同时也是本接口期望的回传形态(见 resolveShareSubPath)。
		result.Items[i].Node.Path = relativeToShareRoot(rootNode.Path, result.Items[i].Node.Path)
	}

	return result, nil
}

// resolveShareSubPath 把外部传入的子路径解析为分享子树内的绝对路径。
//
// 同时接受两种写法:
//   - 相对写法(推荐,也是 GET /s/:token/list 下发的形态):"in.txt"、"sub/dir";
//   - 绝对写法(历史/第三方客户端):若本身已落在分享根子树内,自动按原样采用,
//     避免与根路径拼接出重复前缀。
//
// 解析结果必须仍在分享根子树内,否则拒绝(防 "../../" 穿越到分享范围外)。
func resolveShareSubPath(rootPath, subPath string) (string, error) {
	rootPath = pkgpath.Normalize(rootPath)
	if subPath == "" {
		return rootPath, nil
	}
	sub := pkgpath.Normalize(subPath)
	// 绝对写法:已位于分享根子树内,直接采用
	if strings.HasPrefix(sub, rootPath+"/") {
		return sub, nil
	}
	full := pkgpath.Join(rootPath, sub)
	if full != rootPath && !strings.HasPrefix(full, rootPath+"/") {
		return "", response.NewApiError(response.ErrCodeParamInvalid, "路径超出分享范围")
	}
	return full, nil
}

// relativeToShareRoot 把分享子树内的绝对路径改写成相对分享根的写法。
// 根自身返回空串(与"未指定子路径"等价)。非子树内路径原样返回(不应发生)。
func relativeToShareRoot(rootPath, full string) string {
	rootPath = pkgpath.Normalize(rootPath)
	if full == rootPath {
		return ""
	}
	if rest, ok := strings.CutPrefix(full, rootPath+"/"); ok {
		return rest
	}
	return full
}

// ============================================================================
// 管理接口 — ListMine / Update / Delete
// ============================================================================

// ListMine 列出当前用户的分享列表(分页 + 多条件筛选)。
//
// OwnerID 由本方法强制覆盖为当前用户:仓储层 OwnerID=0 表示"不限属主"
// (管理端全站语义),若把调用方传入的值原样透传,普通用户的列表会退化成全站可见。
func (s *ShareService) ListMine(ctx context.Context, user *UserContext, f repository.ShareListFilter) ([]*ShareListItem, int64, error) {
	f.OwnerID = user.UserID
	shares, total, err := s.shareRepo.ListShares(ctx, f)
	if err != nil {
		return nil, 0, fmt.Errorf("share: ListMine: %w", err)
	}
	return s.buildListItems(ctx, shares, false), total, nil
}

// ListAll 列出全站分享(管理端专用)。
//
// 权限校验由调用方所在路由组的 RequireAdmin 中间件保证;此处不区分属主,
// 并解析属主用户名供"按分享人"展示。
func (s *ShareService) ListAll(ctx context.Context, f repository.ShareListFilter) ([]*ShareListItem, int64, error) {
	shares, total, err := s.shareRepo.ListShares(ctx, f)
	if err != nil {
		return nil, 0, fmt.Errorf("share: ListAll: %w", err)
	}
	return s.buildListItems(ctx, shares, true), total, nil
}

// buildListItems 组装分享列表项:批量补齐节点元信息,可选补齐属主用户名。
//
// withOwner 仅管理端为 true —— 用户侧列表里属主恒为自己,多查一次用户表没有意义。
// 节点或属主已不存在时对应字段留空,不做报错:僵尸分享(节点已删除但链接仍在)
// 恰恰是管理端需要看到并清理的对象。
func (s *ShareService) buildListItems(ctx context.Context, shares []*models.Share, withOwner bool) []*ShareListItem {
	// 批量查询所有分享关联的节点(单次 WHERE id IN,消除逐条 FindByID 的 N+1)
	nodeIDs := make([]int64, 0, len(shares))
	for _, share := range shares {
		nodeIDs = append(nodeIDs, share.NodeID)
	}
	nodeMap := make(map[int64]*models.Node, len(nodeIDs))
	if len(nodeIDs) > 0 {
		if nodes, err := s.nodeRepo.FindByIDs(ctx, nodeIDs); err == nil {
			for _, n := range nodes {
				nodeMap[n.ID] = n
			}
		}
		// 查询失败时降级:NodeName/NodePath 留空(与原实现容错行为一致)
	}

	// 属主用户名缓存:同一属主只解析一次
	ownerNames := make(map[int64]string)

	items := make([]*ShareListItem, 0, len(shares))
	for _, share := range shares {
		item := &ShareListItem{
			Share:   share,
			OwnerID: share.OwnerID,
		}
		// 关联节点名称(节点已删除时留空)
		if node, ok := nodeMap[share.NodeID]; ok && node != nil {
			item.NodeName = node.Name
			item.NodePath = node.Path
		}
		if withOwner && s.userRepo != nil {
			name, ok := ownerNames[share.OwnerID]
			if !ok {
				if u, uerr := s.userRepo.FindByID(ctx, share.OwnerID); uerr == nil && u != nil {
					name = u.Username
				}
				ownerNames[share.OwnerID] = name
			}
			item.OwnerName = name
		}
		items = append(items, item)
	}

	return items
}

// Update 更新分享(密码/有效期/限额)。校验 owner。
func (s *ShareService) Update(ctx context.Context, user *UserContext, shareID int64, req ShareUpdateReq) error {
	// 查找分享
	share, err := s.shareRepo.FindByID(ctx, shareID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("share: Update find: %w", err)
	}

	// 校验 owner(admin 可操作所有)
	if user.Role != "admin" && share.OwnerID != user.UserID {
		return response.ErrNoPermission
	}

	// 备注为必填项,因此 PATCH 不允许把它改成空串(只允许缺失 = 不修改)。
	if req.Remark != nil {
		remark := strings.TrimSpace(*req.Remark)
		if remark == "" {
			return response.NewApiError(response.ErrCodeParamInvalid, "分享备注不能为空")
		}
		if utf8.RuneCountInString(remark) > maxShareRemarkLen {
			return response.NewApiError(response.ErrCodeParamInvalid,
				fmt.Sprintf("分享备注不能超过 %d 个字符", maxShareRemarkLen))
		}
		share.Remark = remark
	}

	// PATCH 语义:仅更新非 nil 字段
	if req.Password != nil {
		if *req.Password == "" {
			// 空字符串 = 取消密码保护
			share.Password = nil
		} else {
			hash, err := bcrypt.GenerateFromPassword([]byte(*req.Password), bcrypt.DefaultCost)
			if err != nil {
				return fmt.Errorf("share: Update bcrypt: %w", err)
			}
			h := string(hash)
			share.Password = &h
		}
	}
	if req.ExpireAt != nil {
		share.ExpireAt = req.ExpireAt
	}
	if req.MaxDownloads != nil {
		// 校验 MaxDownloads:负值拒绝;0 归一化为 nil(= 取消下载限额)
		if *req.MaxDownloads < 0 {
			return response.NewApiError(response.ErrCodeParamInvalid, "maxDownloads 不能为负数")
		}
		share.MaxDownloads = normalizeMaxDownloads(req.MaxDownloads)
	}

	if err := s.shareRepo.Update(ctx, share); err != nil {
		return fmt.Errorf("share: Update repo: %w", err)
	}

	// 密码变更/取消后,该分享所有已验证的 Redis session 立即失效,
	// 防止知道旧密码的访问者凭旧 session 继续免密访问
	if req.Password != nil {
		s.revokeShareSessions(ctx, share.Token)
	}

	return nil
}

// normalizeMaxDownloads 把下载次数限额中的 0 归一化为 nil(不限)。
//
// 语义约定:MaxDownloads 为 nil = 不限,文档与前端表单都按"留空/0 = 不限"理解。
// 若把 0 原样入库,下载判定 downloads(0) >= max_downloads(0) 恒为真、
// 原子递增条件 downloads < max_downloads 恒为假,于是**首次下载就返回
// "下载次数已用尽"(3004)** —— 与"0 = 不限"完全相反,且用户无法自救
// (PATCH 传 0 也是同样的坑)。
func normalizeMaxDownloads(v *int32) *int32 {
	if v != nil && *v == 0 {
		return nil
	}
	return v
}

// Delete 取消分享(token 立即失效)。校验 owner。
func (s *ShareService) Delete(ctx context.Context, user *UserContext, shareID int64) error {
	// 查找分享
	share, err := s.shareRepo.FindByID(ctx, shareID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("share: Delete find: %w", err)
	}

	// 校验 owner(admin 可操作所有)
	if user.Role != "admin" && share.OwnerID != user.UserID {
		return response.ErrNoPermission
	}

	if err := s.shareRepo.Delete(ctx, shareID); err != nil {
		return fmt.Errorf("share: Delete repo: %w", err)
	}

	// 清理该分享的已验证 session(按 token 匹配值删除)
	s.revokeShareSessions(ctx, share.Token)

	return nil
}

// ============================================================================
// 辅助函数
// ============================================================================

// ============================================================================
// 分享密码防爆破锁定(与 auth_service 的登录锁定同模式)
// ============================================================================

// shareMaxFailAttempts 同一 token+IP 的密码失败次数上限(L1 细粒度)。
const shareMaxFailAttempts = 5

// shareFailLockTTL 首次失败后计数器的存活时长(即锁定窗口)。
const shareFailLockTTL = 15 * time.Minute

// shareMaxGlobalFailAttempts 同一 token 全局(不区分 IP)的失败次数上限(L2 兜底)。
//
// 取值远高于单 IP 上限:公司/校园网同一出口 IP 下几十人各输错一两次也远达不到,
// 不会新增误伤;而"不断换 IP"的分布式撞库会持续累计并触发,
// 兜住 L1 按 IP 计数漏掉的攻击面。
const shareMaxGlobalFailAttempts = 100

// shareGlobalFailLockTTL 全局计数器的窗口(与 L1 同窗口,便于推理与排障)。
const shareGlobalFailLockTTL = 15 * time.Minute

// 分享密码防爆破计数器的两个 scope。
const (
	sharePassScope       = "share-pass"
	sharePassGlobalScope = "share-pass-global"
)

// shareLocked 判断指定计数器是否已达到锁定上限。
//
// fail-open(Redis 故障时不阻塞分享访问)是有意的可用性取舍,但必须留痕:
// 否则"分享密码防爆破失效"在日志里没有任何痕迹。键不存在属正常状态,不记 Warn。
func (s *ShareService) shareLocked(ctx context.Context, scope, key string, max int) bool {
	val, err := s.redis.Get(ctx, cache.RateLimitKey(scope, key))
	if err != nil {
		if !errors.Is(err, cache.ErrNil) {
			logger.Warn("share: check password lock failed, fail-open",
				zap.String("scope", scope), zap.Error(err))
		}
		return false
	}
	cnt, convErr := strconv.Atoi(val)
	return convErr == nil && cnt >= max
}

// recordShareFailure 记录一次密码失败;首次失败时原子设置锁定 TTL。
func (s *ShareService) recordShareFailure(ctx context.Context, scope, key string, ttl time.Duration) {
	// 与 auth 侧同口径:必须用 IncrWithTTL 原子完成,分离的 Incr/Expire
	// 一旦 Expire 未生效会留下永久计数键,分享密码被永久锁定。
	if _, err := s.redis.IncrWithTTL(ctx, cache.RateLimitKey(scope, key), ttl); err != nil {
		logger.Warn("share: record password failure failed", zap.Error(err))
	}
}

// clearShareFailures 密码验证成功后清除失败计数。
func (s *ShareService) clearShareFailures(ctx context.Context, scope, key string) {
	_, _ = s.redis.Del(ctx, cache.RateLimitKey(scope, key))
}

// ============================================================================
// 双层计数组合入口(Verify 与带密码访问共用,保证口径一致)
// ============================================================================
//
//   L1 细粒度 (token+IP) : 5 次   → 只锁当前出口 IP,把单点爆破的误伤面限制在同源 IP
//   L2 全局   (token)    : 100 次 → 兜住"不断换 IP"的分布式撞库
//
// 取舍说明:
//   - 只留 L1:攻击者换 IP 即可绕过,计数形同虚设;
//   - 只留 L2:任何人拿到链接输错几次就能把整个分享锁死,拒绝服务成本过低。
//   - L1 仍带 IP,因此 NAT/办公网下同一出口 IP 的互锁是**保留**的已知代价
//     (这是有意保留的可用性取舍:去掉 IP 会让 DoS 门槛从"同 IP"降为"任何人")。

// sharePassLocked 两层任一达到上限即视为锁定。
func (s *ShareService) sharePassLocked(ctx context.Context, token, clientIP string) bool {
	if s.redis == nil {
		return false
	}
	if s.shareLocked(ctx, sharePassScope, token+":"+clientIP, shareMaxFailAttempts) {
		return true
	}
	return s.shareLocked(ctx, sharePassGlobalScope, token, shareMaxGlobalFailAttempts)
}

// recordSharePassFailure 一次密码失败同时累加两层计数。
func (s *ShareService) recordSharePassFailure(ctx context.Context, token, clientIP string) {
	if s.redis == nil {
		return
	}
	s.recordShareFailure(ctx, sharePassScope, token+":"+clientIP, shareFailLockTTL)
	s.recordShareFailure(ctx, sharePassGlobalScope, token, shareGlobalFailLockTTL)
}

// clearSharePassFailures 验证成功后清除两层计数(成功即视为正常使用)。
func (s *ShareService) clearSharePassFailures(ctx context.Context, token, clientIP string) {
	if s.redis == nil {
		return
	}
	s.clearShareFailures(ctx, sharePassScope, token+":"+clientIP)
	s.clearShareFailures(ctx, sharePassGlobalScope, token)
}

// generateShareToken 生成 32 字节随机 token,返回 base64url 编码字符串。
func generateShareToken() (string, error) {
	b := make([]byte, shareTokenBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// shareSessionKey 构造分享会话的 Redis key。
func shareSessionKey(session string) string {
	return fmt.Sprintf("%s:%s", shareSessionPrefix, session)
}

// shareTokenIndexKey 构造"分享 token → 其下所有会话 key"的反向索引集合 key。
// 撤销分享时据此精确删除该 token 的会话,避免对全量会话做 SCAN。
func shareTokenIndexKey(token string) string {
	return fmt.Sprintf("%s:idx:%s", shareSessionPrefix, token)
}

// PublicURL 返回对外公开 URL,供 handler 设置 cookie 的 Secure 属性等场景使用。
func (s *ShareService) PublicURL() string {
	return s.publicURL
}

// UsernameOf 尽力解析用户名(分享审计日志用);解析失败返回空串而非错误。
func (s *ShareService) UsernameOf(ctx context.Context, userID int64) string {
	if s.userRepo == nil || userID == 0 {
		return ""
	}
	if u, err := s.userRepo.FindByID(ctx, userID); err == nil && u != nil {
		return u.Username
	}
	return ""
}

// ShareAuditInfo 返回审计所需的分享快照(被分享节点的路径、分享属主 ID)。
// 任一步解析失败时对应字段返回零值,不报错 —— 审计不应因元信息缺失而丢失。
//
// 必须在删除分享**之前**调用:分享一删,node_id 就无从查起了。
func (s *ShareService) ShareAuditInfo(ctx context.Context, shareID int64) (nodePath string, ownerID int64) {
	share, err := s.shareRepo.FindByID(ctx, shareID)
	if err != nil || share == nil {
		return "", 0
	}
	node, err := s.nodeRepo.FindByID(ctx, share.NodeID)
	if err != nil || node == nil {
		return "", share.OwnerID
	}
	return node.Path, share.OwnerID
}

// ResolveOwnerID 按用户名解析用户 ID(供管理端"按分享人筛选")。
//
// 返回 found=false 表示用户不存在,调用方应据此返回空结果而非报错 ——
// 报错会把该接口变成一个可探测"某用户名是否存在"的枚举器。
func (s *ShareService) ResolveOwnerID(ctx context.Context, username string) (int64, bool, error) {
	name := usernameutil.Normalize(username)
	if name == "" || s.userRepo == nil {
		return 0, false, nil
	}
	u, err := s.userRepo.FindByUsername(ctx, name)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return 0, false, nil
		}
		return 0, false, fmt.Errorf("share: resolve owner %q: %w", name, err)
	}
	if u == nil {
		return 0, false, nil
	}
	return u.ID, true, nil
}

// isValidSession 检查 session 是否为指定 token 的有效已验证会话。
func (s *ShareService) isValidSession(ctx context.Context, token, session string) bool {
	if session == "" {
		return false
	}
	key := shareSessionKey(session)
	val, err := s.redis.Get(ctx, key)
	if err != nil {
		return false
	}
	return val == token
}

// HasValidSession 供 handler 检查分享 cookie 中的 session 是否有效。
// handler 据此决定是否走免密路径,避免每个请求都执行 bcrypt 校验。
func (s *ShareService) HasValidSession(ctx context.Context, token, session string) bool {
	if s.redis == nil {
		return false
	}
	return s.isValidSession(ctx, token, session)
}

// revokeShareSessions 按 token 删除该分享全部已验证的 Redis session。
//
// session key 结构为 scloud:share:session:<session>(值为分享 token),
// 没有"按 token → sessions"的索引,因此用 SCAN 匹配前缀后逐个比对值删除。
// 分享 session 数量有限(30 分钟 TTL 自动清理),SCAN 开销可忽略;
// Redis 不可用时静默跳过(各请求会因 token 失效/密码校验兜底)。
func (s *ShareService) revokeShareSessions(ctx context.Context, token string) {
	if s.redis == nil {
		return
	}
	client := s.redis.Client()
	idxKey := shareTokenIndexKey(token)

	// 优先用反向索引精确删除该 token 的会话(无全表 SCAN)。
	if exists, err := client.Exists(ctx, idxKey).Result(); err == nil && exists > 0 {
		keys, err := client.SMembers(ctx, idxKey).Result()
		if err != nil {
			logger.Warn("share: read session index failed", zap.Error(err))
			return
		}
		for _, k := range keys {
			if _, err := client.Del(ctx, k).Result(); err != nil {
				logger.Warn("share: delete share session failed", zap.String("key", k), zap.Error(err))
			}
		}
		if _, err := client.Del(ctx, idxKey).Result(); err != nil {
			logger.Warn("share: delete session index failed", zap.String("key", idxKey), zap.Error(err))
		}
		// 不 return:索引可能不全(历史会话写入时未进索引),继续走 SCAN 兜底,
		// 多一次 SCAN 换取"吊销后无残留会话"(30min TTL 窗口)。
	}

	// 反向索引缺失或不全:全表 SCAN 兜底。
	pattern := shareSessionPrefix + ":*"
	var cursor uint64
	for {
		keys, next, err := client.Scan(ctx, cursor, pattern, 100).Result()
		if err != nil {
			logger.Warn("share: scan sessions for revoke failed", zap.Error(err))
			return
		}
		for _, k := range keys {
			val, err := client.Get(ctx, k).Result()
			if err != nil || val != token {
				continue
			}
			if _, err := client.Del(ctx, k).Result(); err != nil {
				logger.Warn("share: delete share session failed", zap.String("key", k), zap.Error(err))
			}
		}
		cursor = next
		if cursor == 0 {
			return
		}
	}
}

// ShareDownload 通过分享 token 下载(委托给 DownloadService)。
// 此方法为 handler 提供便捷入口,实际下载逻辑由 DownloadService.DownloadShared 完成。
func (s *ShareService) ShareDownload(ctx context.Context, downloadSvc *DownloadService, token, passwordOrSession, subPath, as string, w http.ResponseWriter, r *http.Request) error {
	return downloadSvc.DownloadShared(ctx, token, passwordOrSession, subPath, as, w, r)
}

// 确保 id 包被引用(分享 ID 由 repo 层生成,此处保留以备扩展)。
var _ = id.Next
