package service

import (
	"archive/zip"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"

	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/logger"
	pkglmime "scloud/internal/pkg/mime"
	pkgpath "scloud/internal/pkg/path"
	"scloud/internal/repository"
	"scloud/internal/storage"
)

// ============================================================================
// 跨模块端口接口(由分享模块实现,通过构造函数注入)
// ============================================================================

// ShareAccessor 提供分享校验与下载计数能力,实现由 share_service 提供。
type ShareAccessor interface {
	// VerifyAndGet 校验 token / 密码 / 过期 / 下载次数,返回分享记录。
	// clientIP 用于分享密码的失败锁定(防止匿名在线穷举)。
	VerifyAndGet(ctx context.Context, token, password, clientIP string) (*models.Share, error)
	// RecordDownload 记 downloads++ 并记录 sc_share_visits。
	RecordDownload(ctx context.Context, shareID int64, ip, ua string) error
}

// defaultMaxZipEntries 单次 zip 打包的默认条目上限,防止超大目录耗尽资源。
const defaultMaxZipEntries = 10000

// zipPermBatchSize 是 zip 权限校验的分批大小:每批一次批量查询,而不是
// 每个节点两次节点查询(逐节点 Check 在万级目录下最多产生约两万次查询,
// 见 R8 性能 #7)。
const zipPermBatchSize = 500

// ============================================================================
// DownloadService — 流式下载 / Range / zip 打包
// ============================================================================

// DownloadService 实现下载模块的全部业务逻辑。
type DownloadService struct {
	nodeRepo      repository.NodeRepository
	storageMgr    storage.Manager
	perm          PermissionChecker // 定义见 upload_service.go
	share         ShareAccessor
	maxZipEntries int
}

// NewDownloadService 创建下载服务实例。
// maxZipEntries <= 0 时使用默认值;share 可为 nil(未启用分享时)。
func NewDownloadService(
	nodeRepo repository.NodeRepository,
	storageMgr storage.Manager,
	perm PermissionChecker,
	share ShareAccessor,
	maxZipEntries int,
) *DownloadService {
	if maxZipEntries <= 0 {
		maxZipEntries = defaultMaxZipEntries
	}
	return &DownloadService{
		nodeRepo:      nodeRepo,
		storageMgr:    storageMgr,
		perm:          perm,
		share:         share,
		maxZipEntries: maxZipEntries,
	}
}

// ============================================================================
// Download — 单文件 / 目录 zip 下载(带 Range)
// ============================================================================

// Download 按路径下载:目录或 as=zip 走流式 zip,单文件走 Range 流式输出。
func (s *DownloadService) Download(ctx context.Context, userID int64, p, as string, w http.ResponseWriter, r *http.Request) error {
	np := pkgpath.Normalize(p)
	node, err := s.nodeRepo.FindByPath(ctx, np)
	if err != nil || node == nil {
		return response.ErrNotFound
	}
	if err := s.perm.Check(ctx, userID, np, PermDownload); err != nil {
		return err
	}
	if node.IsDir || as == "zip" {
		return s.streamZip(ctx, userID, node, w)
	}
	return s.streamNode(ctx, node, w, r)
}

// ============================================================================
// DownloadShared — 分享下载
// ============================================================================

// DownloadShared 以分享访问者身份下载(兼容旧签名)。
// clientIP 未指定时仅从 RemoteAddr 提取(不信任 X-Forwarded-For)。
// 新代码请使用 DownloadSharedWithIP 传入 gin 已校验的 c.ClientIP()。
func (s *DownloadService) DownloadShared(ctx context.Context, token, password, subPath, as string, w http.ResponseWriter, r *http.Request) error {
	return s.DownloadSharedWithIP(ctx, token, password, subPath, as, "", w, r)
}

// DownloadSharedWithIP 以分享访问者身份下载。先校验 token/密码/过期/次数,
// 原子占用一次下载名额(失败即拒绝,防止并发击穿)后再以分享者身份流式输出。
// clientIP 为调用方传入的已校验客户端 IP(如 gin c.ClientIP()),为空时回退 RemoteAddr。
func (s *DownloadService) DownloadSharedWithIP(ctx context.Context, token, password, subPath, as, clientIP string, w http.ResponseWriter, r *http.Request) error {
	if s.share == nil {
		return response.NewApiError(response.ErrCodeNotFound, "分享下载未启用")
	}
	// 先解析客户端 IP:既用于分享密码的失败锁定(防匿名穷举),
	// 也用于后续下载计数;clientIP 为空时回退 RemoteAddr(不信任 X-Forwarded-For)。
	ip := clientIP
	if ip == "" {
		ip = clientIPFromRequest(r)
	}

	share, err := s.share.VerifyAndGet(ctx, token, password, ip)
	if err != nil {
		return err
	}
	root, err := s.nodeRepo.FindByID(ctx, share.NodeID)
	if err != nil || root == nil {
		return response.ErrNotFound
	}

	// 解析目标节点:分享根或其子路径。
	target := root
	if subPath != "" {
		// 安全校验:先规范化再校验目标路径必须仍在分享根节点子树内,
		// 防止通过 ../ 等穿越到分享范围之外下载系统内任意文件。
		subPath = pkgpath.Normalize(subPath)
		full := pkgpath.Join(root.Path, subPath)
		if full != root.Path && !strings.HasPrefix(full, root.Path+"/") {
			return response.NewApiError(response.ErrCodeParamInvalid, "路径超出分享范围")
		}
		target, err = s.nodeRepo.FindByPath(ctx, full)
		if err != nil || target == nil {
			return response.ErrNotFound
		}
	}

	// 分享链路的两道校验缺一不可,且**必须在占用下载名额之前**完成:
	// ① 目标节点自身的 PermDownload;② 目录 zip 的子树逐节点校验(planZip
	// → validateZipTree/checkZipNodes)与条目上限。
	// 被拒绝的请求不得产生副作用(消耗 maxDownloads),否则匿名访客连打几次
	// 403 就能把限量分享锁死;见 P-58。
	if err := s.perm.Check(ctx, share.OwnerID, target.Path, PermDownload); err != nil {
		return err
	}
	var plan *zipPlan
	if target.IsDir || as == "zip" {
		// planZip 只做元数据与权限预检,不写任何响应头,可安全地提前到
		// RecordDownload 之前;它产出的子树快照随后由 streamZipWithPlan 复用。
		var err error
		plan, err = s.planZip(ctx, share.OwnerID, target)
		if err != nil {
			return err
		}
	}

	// 先原子占用一次下载名额,失败即拒绝,再开始流式输出。
	// 保持在写响应头之前递增是刻意的:原实现"先完整输出内容、后递增计数"
	// 存在并发击穿窗口(N 个并发请求同时通过读判断后全部完成下载,而原子
	// 递增只有一次成功,实际交付 N 份、计数仅 +1)。
	if err := s.share.RecordDownload(ctx, share.ID, ip, r.UserAgent()); err != nil {
		return err
	}

	if plan != nil {
		return s.streamZipWithPlan(ctx, share.OwnerID, target, plan, w)
	}
	return s.streamNode(ctx, target, w, r)
}

// ============================================================================
// 单文件流式下载(含 Range)
// ============================================================================

// streamNode 将单个文件节点流式输出到 w,支持 Range 请求。
func (s *DownloadService) streamNode(ctx context.Context, node *models.Node, w http.ResponseWriter, r *http.Request) error {
	if node.StoragePath == nil {
		return response.ErrNotFound
	}
	st, err := s.storageMgr.Get(node.StorageID)
	if err != nil {
		return response.NewApiError(response.ErrCodeStorageWriteFail, "存储后端不可用")
	}

	// Range 请求:返回 206 Partial Content。
	// 多段 Range(bytes=a-b,c-d)本服务未实现 multipart/byteranges,按 RFC 7233
	// 的合规做法是**忽略 Range 返回完整内容**,而不是只回第一段却声明 206
	// —— 后者会让客户端以为自己拿到了请求的全部区间。
	if rh := r.Header.Get("Range"); rh != "" && !isMultipartRange(rh) {
		return s.streamRange(ctx, st, *node.StoragePath, node, rh, w)
	}

	rc, info, err := st.Get(ctx, *node.StoragePath)
	if err != nil {
		return response.NewApiError(response.ErrCodeStorageWriteFail, "读取对象失败")
	}
	defer rc.Close()

	size := node.SizeBytes
	if info != nil {
		size = info.Size
	}
	setDownloadHeaders(w, node.Name, mimeTypeOf(node), size)
	w.Header().Set("Accept-Ranges", "bytes")
	w.WriteHeader(http.StatusOK)
	buf := getCopyBuf()
	defer putCopyBuf(buf)
	if _, err := io.CopyBuffer(w, rc, buf); err != nil {
		logger.S().Warnw("download stream copy failed", "path", node.Path, "err", err)
	}
	return nil
}

// streamRange 处理单段 Range 请求(bytes=start-end / start- / -suffix)。
func (s *DownloadService) streamRange(ctx context.Context, st storage.Storage, p string, node *models.Node, rangeHeader string, w http.ResponseWriter) error {
	size := node.SizeBytes
	start, end, ok := parseRange(rangeHeader, size)
	if !ok {
		w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", size))
		w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
		return nil
	}
	length := end - start + 1
	rc, err := st.RangeGet(ctx, p, start, length)
	if err != nil {
		return response.NewApiError(response.ErrCodeStorageWriteFail, "范围读取失败")
	}
	defer rc.Close()

	w.Header().Set("Content-Type", mimeTypeOf(node))
	// Content-Disposition 必须与整文件下载一致:缺了它,text/html、image/svg+xml
	// 这类"可渲染"类型会在 206 响应里被浏览器内联渲染(同源上下文),
	// 变成存储型 XSS / 钓鱼面。整文件分支由 setDownloadHeaders 负责,
	// 这里此前漏设,导致"带 Range 就拿不到 attachment"。
	w.Header().Set("Content-Disposition", contentDisposition(node.Name))
	w.Header().Set("Content-Length", strconv.FormatInt(length, 10))
	w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, size))
	w.Header().Set("Accept-Ranges", "bytes")
	w.WriteHeader(http.StatusPartialContent)
	buf := getCopyBuf()
	defer putCopyBuf(buf)
	if _, err := io.CopyBuffer(w, rc, buf); err != nil {
		logger.S().Warnw("range stream copy failed", "path", node.Path, "err", err)
	}
	return nil
}

// isMultipartRange 判断 Range 头是否为多段请求(bytes=a-b,c-d)。
//
// 本服务只实现单段 206;多段时由调用方忽略 Range 返回完整内容(200),
// 而不是"只取首段冒充 206"。
func isMultipartRange(header string) bool {
	const prefix = "bytes="
	if !strings.HasPrefix(header, prefix) {
		return false
	}
	return strings.Contains(header[len(prefix):], ",")
}

// parseRange 解析 "bytes=start-end",返回 [start,end] 闭区间。
// 支持三种形式:bytes=0-100、bytes=0-(到末尾)、bytes=-100(末尾 100 字节)。
// 多段 Range(bytes=a-b,c-d)按 RFC 7233 处理:服务端未实现 multipart/byteranges,
// 降级为只取第一个段返回 206(原先直接解析失败返回 416)。
func parseRange(h string, size int64) (start, end int64, ok bool) {
	const prefix = "bytes="
	if !strings.HasPrefix(h, prefix) {
		return 0, 0, false
	}
	spec := h[len(prefix):]
	// 多段请求:只处理首段。
	if idx := strings.Index(spec, ","); idx >= 0 {
		spec = spec[:idx]
	}
	dash := strings.Index(spec, "-")
	if dash < 0 {
		return 0, 0, false
	}
	s, e := spec[:dash], spec[dash+1:]
	if size <= 0 {
		return 0, 0, false
	}
	if s == "" {
		// 后缀形式:最后 n 字节。
		n, err := strconv.ParseInt(e, 10, 64)
		if err != nil || n <= 0 {
			return 0, 0, false
		}
		if n > size {
			n = size
		}
		start = size - n
		end = size - 1
	} else {
		n, err := strconv.ParseInt(s, 10, 64)
		if err != nil || n < 0 || n >= size {
			return 0, 0, false
		}
		start = n
		if e == "" {
			end = size - 1
		} else {
			m, err := strconv.ParseInt(e, 10, 64)
			if err != nil || m < start {
				return 0, 0, false
			}
			if m >= size {
				m = size - 1
			}
			end = m
		}
	}
	return start, end, true
}

// ============================================================================
// 目录 zip 流式打包(不落磁盘)
// ============================================================================

// zipPlan zip 打包计划:前置校验通过后的遍历数据。
//
// childMap 非 nil 表示已在 planZip 中一次性取到整棵子树的元数据,
// 流式写入阶段直接复用该快照(不再重复查询、也不重复做权限校验);
// 为 nil 表示仓储不支持子树查询,流式阶段走逐层分页回退实现。
type zipPlan struct {
	childMap map[int64][]*models.Node
	entries  int // 预计写入的条目数(含顶层目录条目),用于条目上限预检
}

// planZip 在写响应头之前完成所有"可提前判定"的校验。
//
// 为什么必须前置:HTTP 响应头一旦写出(200 + application/zip),后续任何失败
// 都无法再改成 4xx/5xx —— 客户端只会收到一个 HTTP 200 的半截 zip,错误仅落在
// 服务端日志里(表现为"下载成功但解压报错"),而权限被收窄、条目超限、对象缺失
// 这三类失败本来是完全可以在打包前判定的。
//
// 校验内容:
//   - 单文件:存储对象存在(真正的读取仍留在流式阶段);
//   - 目录:条目总数不超过 maxZipEntries;userID > 0 时子树内每个节点都有
//     PermDownload(ACL 只挂目录、深层可收窄,只校验根会造成越权打包)。
//
// userID <= 0 表示分享通道(以分享 token 为授权边界),跳过逐节点权限校验。
func (s *DownloadService) planZip(ctx context.Context, userID int64, root *models.Node) (*zipPlan, error) {
	// 单文件:确认对象存在即可(体积校验无必要,读取失败本就会中断流)。
	if !root.IsDir {
		if root.StoragePath == nil || *root.StoragePath == "" {
			return nil, response.ErrNotFound
		}
		st, err := s.storageMgr.Get(root.StorageID)
		if err != nil {
			return nil, response.NewApiError(response.ErrCodeStorageWriteFail, "存储后端不可用")
		}
		if _, statErr := st.Stat(ctx, *root.StoragePath); statErr != nil {
			return nil, response.ErrNotFound
		}
		return &zipPlan{entries: 1}, nil
	}

	// 目录:含顶层目录条目本身。
	plan := &zipPlan{entries: 1}

	if sl, ok := s.nodeRepo.(subtreeLister); ok {
		nodes, err := sl.ListSubtreeByPath(ctx, root.Path)
		if err != nil {
			return nil, response.NewApiError(response.ErrCodeDatabaseError, "列目录失败")
		}
		plan.childMap = buildChildMap(nodes)
		if err := s.validateZipTree(ctx, userID, root.ID, plan.childMap, plan); err != nil {
			return nil, err
		}
		return plan, nil
	}

	// 回退路径:仓储不支持一次取子树 → 先做一遍纯元数据遍历(不读内容)做校验,
	// 校验通过后再由流式阶段逐层分页读取并写入。
	if err := s.validateZipTreePaged(ctx, userID, root, plan); err != nil {
		return nil, err
	}
	return plan, nil
}

// checkZipNodes 分批做批量权限校验:一批一次批量查询,消除逐节点 N+1。
// userID <= 0(分享通道)时由调用方跳过(以分享 token 为授权边界)。
func (s *DownloadService) checkZipNodes(ctx context.Context, userID int64, nodes []*models.Node) error {
	for i := 0; i < len(nodes); i += zipPermBatchSize {
		end := i + zipPermBatchSize
		if end > len(nodes) {
			end = len(nodes)
		}
		if err := s.perm.CheckNodes(ctx, userID, nodes[i:end], PermDownload); err != nil {
			return err
		}
	}
	return nil
}

// validateZipTree 校验子树权限与条目上限(childMap 分支,不读存储内容)。
//
// 先按与 walkZipTree 相同的递归顺序展开子树、同步判定条目上限(超限即返回,
// 不在内存里继续膨胀),再对整批节点做批量权限校验 —— 校验针对的是**同一份快照**,
// 与逐节点校验语义一致,但把 N+1 收敛为每批一次查询。
func (s *DownloadService) validateZipTree(
	ctx context.Context,
	userID int64,
	parentID int64,
	children map[int64][]*models.Node,
	plan *zipPlan,
) error {
	flat := make([]*models.Node, 0, 64)
	exceeded := false
	var collect func(pid int64)
	collect = func(pid int64) {
		for _, child := range children[pid] {
			if exceeded {
				return
			}
			plan.entries++
			if plan.entries > s.maxZipEntries {
				exceeded = true
				return
			}
			flat = append(flat, child)
			if child.IsDir {
				collect(child.ID)
			}
		}
	}
	collect(parentID)

	if exceeded {
		return response.NewApiError(response.ErrCodeParamInvalid, "目录条目过多,超过 zip 打包上限")
	}
	if userID > 0 {
		return s.checkZipNodes(ctx, userID, flat)
	}
	return nil
}

// validateZipTreePaged 逐层分页做前置校验(仓储不支持子树查询时的回退实现)。
// 与校验后的流式写入共用同一排序,保证遍历顺序一致。
func (s *DownloadService) validateZipTreePaged(ctx context.Context, userID int64, parent *models.Node, plan *zipPlan) error {
	page := 1
	const pageSize = 1000
	for {
		children, total, err := s.nodeRepo.FindByParent(ctx, &parent.ID, repository.ListOptions{
			Page:     page,
			PageSize: pageSize,
			Sort:     "name",
			Order:    "asc",
		})
		if err != nil {
			return response.NewApiError(response.ErrCodeDatabaseError, "列目录失败")
		}
		// 权限按批校验(每页一次批量查询);分页期间目录内容可能变化,
		// 因此每页都要对本页子项重新校验,不能依赖前置遍历的结果。
		if userID > 0 {
			if err := s.checkZipNodes(ctx, userID, children); err != nil {
				return err
			}
		}
		for _, child := range children {
			plan.entries++
			if plan.entries > s.maxZipEntries {
				return response.NewApiError(response.ErrCodeParamInvalid, "目录条目过多,超过 zip 打包上限")
			}
			if child.IsDir {
				if err := s.validateZipTreePaged(ctx, userID, child, plan); err != nil {
					return err
				}
			}
		}
		if int64(page*pageSize) >= total || len(children) < pageSize {
			return nil
		}
		page++
	}
}

// streamZip 将节点(文件或目录)流式打包为 zip 写入 w。
// 目录递归遍历子树,每个文件从存储后端流式读取后写入 zip,全程不落地临时文件。
//
// 先调用 planZip 做前置校验(权限/条目上限/对象存在性),只有确认可打包才写出
// 响应头;此后的失败只可能来自存储读取中断等不可预判的情况,此时 zip 已开始输出,
// 无法再改写状态码,由客户端解压报错暴露(日志中记录具体原因)。
func (s *DownloadService) streamZip(ctx context.Context, userID int64, root *models.Node, w http.ResponseWriter) error {
	plan, err := s.planZip(ctx, userID, root)
	if err != nil {
		return err
	}
	return s.streamZipWithPlan(ctx, userID, root, plan, w)
}

// streamZipWithPlan 使用已通过 planZip 预检的快照写出 zip。
// 前置条件:plan 非 nil、由 planZip 产出、且响应头尚未写出。
// 分享通道把 planZip 提前到 RecordDownload 之前(见 DownloadSharedWithIP),
// 复用同一份快照可避免二次列子树与重复权限校验。
func (s *DownloadService) streamZipWithPlan(ctx context.Context, userID int64, root *models.Node, plan *zipPlan, w http.ResponseWriter) error {
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", contentDisposition(root.Name+".zip"))
	w.WriteHeader(http.StatusOK)

	zw := zip.NewWriter(w)
	defer zw.Close()

	count := 0
	if !root.IsDir {
		// 单文件 zip:仅包含文件本身。
		return s.writeNodeToZip(ctx, root, root.Name, zw, &count)
	}
	// 目录 zip:先写入顶层目录条目,再以 root.Name 为前缀递归子项,
	// 使解压后得到同名目录(符合 Windows/macOS 惯例)。
	top := &zip.FileHeader{Name: root.Name + "/", Method: zip.Store}
	top.SetMode(0o755)
	top.Modified = root.UpdatedAt
	if _, err := zw.CreateHeader(top); err != nil {
		return err
	}
	count++
	if err := zw.Flush(); err != nil {
		return err
	}

	// 优先复用 planZip 已取到的子树快照(单条查询,且权限已在该快照上校验过);
	// 仓储不支持子树查询时回退逐层分页(该路径保留逐节点权限校验:分页期间
	// 目录内容可能变化,不能依赖前置遍历的结果)。
	if plan.childMap != nil {
		return s.walkZipTree(ctx, root.ID, root.Name, plan.childMap, zw, &count)
	}
	return s.walkZipPaged(ctx, userID, root, root.Name, zw, &count)
}

// walkZipTree 基于已按 parent_id 组好的 children 映射递归写入 zip。
//
// 前置条件:必须由 planZip 校验通过后调用 —— 逐节点权限与条目上限是在
// planZip 中针对**同一份快照**校验的,此处不再重复 PermCheck
// (每次 Check 至少两次节点查询,大目录下会成倍放大 DB 压力),
// 因此本函数不接收 userID:它无法独立完成授权判断。count 仍保留兜底。
func (s *DownloadService) walkZipTree(ctx context.Context, parentID int64, prefix string, children map[int64][]*models.Node, zw *zip.Writer, count *int) error {
	for _, child := range children[parentID] {
		if *count >= s.maxZipEntries {
			return response.NewApiError(response.ErrCodeParamInvalid, "目录条目过多,超过 zip 打包上限")
		}
		rel := child.Name
		if prefix != "" {
			rel = prefix + "/" + child.Name
		}
		if child.IsDir {
			fh := &zip.FileHeader{Name: rel + "/", Method: zip.Store}
			fh.SetMode(0o755)
			fh.Modified = child.UpdatedAt
			if _, err := zw.CreateHeader(fh); err != nil {
				return err
			}
			*count++
			if err := zw.Flush(); err != nil {
				return err
			}
			if err := s.walkZipTree(ctx, child.ID, rel, children, zw, count); err != nil {
				return err
			}
		} else {
			if err := s.writeNodeToZip(ctx, child, rel, zw, count); err != nil {
				return err
			}
		}
	}
	return nil
}

// walkZipPaged 回退实现:逐层分页查询子项并写入 zip。
func (s *DownloadService) walkZipPaged(ctx context.Context, userID int64, parent *models.Node, prefix string, zw *zip.Writer, count *int) error {
	page := 1
	const pageSize = 1000
	for {
		if *count >= s.maxZipEntries {
			return response.NewApiError(response.ErrCodeParamInvalid, "目录条目过多,超过 zip 打包上限")
		}
		children, total, err := s.nodeRepo.FindByParent(ctx, &parent.ID, repository.ListOptions{
			Page:     page,
			PageSize: pageSize,
			Sort:     "name",
			Order:    "asc",
		})
		if err != nil {
			return response.NewApiError(response.ErrCodeDatabaseError, "列目录失败")
		}
		// 权限按批校验(每页一次批量查询,与 operation_service.addToZip 同语义);
		// 分页期间目录内容可能变化,故每页重新校验。
		if userID > 0 {
			if err := s.checkZipNodes(ctx, userID, children); err != nil {
				return err
			}
		}
		for _, child := range children {
			if *count >= s.maxZipEntries {
				break
			}
			rel := child.Name
			if prefix != "" {
				rel = prefix + "/" + child.Name
			}
			if child.IsDir {
				fh := &zip.FileHeader{Name: rel + "/", Method: zip.Store}
				fh.SetMode(0o755)
				fh.Modified = child.UpdatedAt
				if _, err := zw.CreateHeader(fh); err != nil {
					return err
				}
				*count++
				if err := zw.Flush(); err != nil {
					return err
				}
				if err := s.walkZipPaged(ctx, userID, child, rel, zw, count); err != nil {
					return err
				}
			} else {
				if err := s.writeNodeToZip(ctx, child, rel, zw, count); err != nil {
					return err
				}
			}
		}
		if int64(page*pageSize) >= total || len(children) < pageSize {
			return nil
		}
		page++
	}
}

// buildChildMap 将平铺的子树节点按 parent_id 分组,并按"目录优先 + 名称升序"
// 排序,与 FindByParent 的排序语义保持一致。隐藏项(以 . 开头)沿用列目录行为过滤。
func buildChildMap(nodes []*models.Node) map[int64][]*models.Node {
	m := make(map[int64][]*models.Node)
	for _, n := range nodes {
		if n.ParentID == nil {
			continue
		}
		if strings.HasPrefix(n.Name, ".") {
			continue
		}
		m[*n.ParentID] = append(m[*n.ParentID], n)
	}
	for id, children := range m {
		sort.SliceStable(children, func(i, j int) bool {
			if children[i].IsDir != children[j].IsDir {
				return children[i].IsDir
			}
			return children[i].Name < children[j].Name
		})
		m[id] = children
	}
	return m
}

// writeNodeToZip 将单个文件节点作为 rel 条目写入 zip。
func (s *DownloadService) writeNodeToZip(ctx context.Context, node *models.Node, rel string, zw *zip.Writer, count *int) error {
	if node.StoragePath == nil {
		return nil
	}
	st, err := s.storageMgr.Get(node.StorageID)
	if err != nil {
		return response.NewApiError(response.ErrCodeStorageWriteFail, "存储后端不可用")
	}
	rc, _, err := st.Get(ctx, *node.StoragePath)
	if err != nil {
		return response.NewApiError(response.ErrCodeStorageWriteFail, "读取对象失败")
	}
	defer rc.Close()

	// 已压缩类型(视频/图片/音频/zip 等)再 Deflate 无收益且极度耗 CPU,改用 Store。
	method := zip.Deflate
	if isAlreadyCompressed(mimeTypeOf(node)) {
		method = zip.Store
	}
	fh := &zip.FileHeader{Name: rel, Method: method}
	fh.SetMode(0o644)
	fh.Modified = node.UpdatedAt
	zfw, err := zw.CreateHeader(fh)
	if err != nil {
		return err
	}
	buf := getCopyBuf()
	defer putCopyBuf(buf)
	if _, err := io.CopyBuffer(zfw, rc, buf); err != nil {
		return response.NewApiError(response.ErrCodeStorageWriteFail, "zip 写入失败")
	}
	*count++
	return zw.Flush()
}

// ============================================================================
// 辅助函数
// ============================================================================

// mimeTypeOf 返回节点 MIME 类型,缺失时回退到默认值。
func mimeTypeOf(n *models.Node) string {
	if n.Mime != nil && *n.Mime != "" {
		return *n.Mime
	}
	return pkglmime.DefaultMIME
}

// setDownloadHeaders 设置通用下载响应头。
func setDownloadHeaders(w http.ResponseWriter, name, mimeType string, size int64) {
	w.Header().Set("Content-Type", mimeType)
	w.Header().Set("Content-Disposition", contentDisposition(name))
	if size > 0 {
		w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	}
}

// contentDisposition 构造 Content-Disposition 头值。
//
// HTTP 头按规范只能是 ISO-8859-1,直接把中文文件名写进 filename="..." 会变成乱码。
// 因此非 ASCII 文件名同时给出:
//   - filename="<ASCII 回退名>"          —— 兼容不支持 RFC 5987 的老客户端
//   - filename* 形式(语言标签为空串,后接百分号编码文件名) —— 现代客户端(含本项目前端)优先使用
func contentDisposition(name string) string {
	if isASCIIPrintable(name) {
		return fmt.Sprintf(`attachment; filename=%q`, name)
	}
	return fmt.Sprintf(`attachment; filename=%q; filename*=UTF-8''%s`,
		asciiFallbackName(name), url.PathEscape(name))
}

// isASCIIPrintable 判断字符串是否全部由可打印 ASCII 组成。
func isASCIIPrintable(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] > 0x7E {
			return false
		}
	}
	return true
}

// asciiFallbackName 把非 ASCII 字符替换为 '_',生成可安全放进引号中的回退名。
func asciiFallbackName(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r >= 0x20 && r <= 0x7E {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "download"
	}
	return b.String()
}

// isAlreadyCompressed 判断 MIME 类型是否已是压缩格式。
// 此类内容再 Deflate 压缩收益近乎为零却极度耗 CPU,zip 打包时应使用 Store。
func isAlreadyCompressed(mimeType string) bool {
	mimeType = strings.ToLower(strings.TrimSpace(mimeType))
	switch {
	// 视频/图片/音频媒体编码本身已压缩
	case strings.HasPrefix(mimeType, "video/"),
		strings.HasPrefix(mimeType, "image/"),
		strings.HasPrefix(mimeType, "audio/"):
		return true
	}
	switch mimeType {
	case "application/zip",
		"application/x-zip-compressed",
		"application/gzip",
		"application/x-gzip",
		"application/x-7z-compressed",
		"application/x-rar-compressed",
		"application/vnd.rar",
		"application/x-tar",
		"application/pdf":
		return true
	}
	return false
}

// clientIPFromRequest 从请求 RemoteAddr 提取客户端 IP。
// 安全修复:不再读取 X-Forwarded-For(该头可被任意伪造);
// 部署在可信反代之后的场景,应调用 DownloadSharedWithIP 传入
// gin 已按 TrustedProxies 配置校验过的 c.ClientIP()。
func clientIPFromRequest(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// copyBufPool 64KB 拷贝缓冲区对象池。
// 下载/zip 打包路径上的每次 io.CopyBuffer 原先都新分配 64KB,
// 高并发下载时 GC 压力大,改用 sync.Pool 复用。
var copyBufPool = sync.Pool{
	New: func() any {
		buf := make([]byte, 64*1024)
		return &buf
	},
}

// getCopyBuf 从对象池获取 64KB 拷贝缓冲区。用完须调用 putCopyBuf 归还。
func getCopyBuf() []byte {
	return (*copyBufPool.Get().(*[]byte))[:]
}

// putCopyBuf 归还拷贝缓冲区到对象池。
func putCopyBuf(buf []byte) {
	if cap(buf) == 64*1024 {
		b := buf[:64*1024]
		copyBufPool.Put(&b)
	}
}
