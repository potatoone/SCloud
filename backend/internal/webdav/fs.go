// Package webdav 的文件系统适配。
//
// fs.go 实现 webdav.FileSystem 接口:
//   - 元数据来自数据库 sc_nodes,避免每次 PROPFIND 遍历真实存储。
//   - 内容读写委托 storage 抽象层。
//   - 每方法调用 PermissionService.Check 做权限校验。
//
// 方法委托关系:
//   - Mkdir       → FileService.Mkdir          (PermUpload)
//   - OpenFile(读) → storage.Get               (PermRead)
//   - OpenFile(写) → storage.Put + 节点创建/更新  (PermUpload)
//   - RemoveAll   → OperationService.Delete    (PermDelete)
//   - Rename      → OperationService.Rename/Move (PermWrite/PermDelete)
//   - Stat        → NodeRepository.FindByPath  (PermRead)
package webdav

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	stdmime "mime"
	"os"
	"strings"
	"time"

	"go.uber.org/zap"
	"golang.org/x/net/webdav"

	"scloud/internal/models"
	"scloud/internal/pkg/id"
	"scloud/internal/pkg/logger"
	pkglmime "scloud/internal/pkg/mime"
	pkgpath "scloud/internal/pkg/path"
	"scloud/internal/repository"
	"scloud/internal/service"
	"scloud/internal/storage"
)

// ============================================================================
// 依赖接口(由外部注入,跨模块只走接口)
// ============================================================================

// FileMkdirer 提供目录创建能力。
// 实现由 service.FileService 提供。
type FileMkdirer interface {
	Mkdir(ctx context.Context, user *service.UserContext, parentPath, name string) (*models.Node, error)
}

// FileOperator 提供文件操作(删除/重命名)能力。
// 实现由 service.OperationService 提供。
type FileOperator interface {
	Delete(ctx context.Context, user *service.UserContext, paths []string) error
	Rename(ctx context.Context, user *service.UserContext, oldPath, newName string) (*models.Node, error)
	Move(ctx context.Context, user *service.UserContext, srcPaths []string, dstPath string) error
}

// PermissionChecker 校验文件权限。
// 实现由 service.PermissionService 提供。
type PermissionChecker interface {
	Check(ctx context.Context, user *service.UserContext, path string, action int) error
}

// UserQuotaManager 提供用户配额管理能力(预扣/增减/查询限额)。
// 实现由 repository.UserRepository 提供,未注入时 WebDAV 写入不做配额校验。
type UserQuotaManager interface {
	FindByID(ctx context.Context, id int64) (*models.User, error)
	// TryIncreaseUsedBytes 原子条件增加已用空间(消除配额 TOCTOU)。
	TryIncreaseUsedBytes(ctx context.Context, id int64, delta int64, quotaBytes int64) (bool, error)
	// IncrementUsedBytes 原子增减已用空间(delta 为负表示释放)。
	IncrementUsedBytes(ctx context.Context, id int64, delta int64) error
}

// UploadTaskDispatcher 将上传完成的节点接入异步任务管线
// (病毒扫描/缩略图生成),与 REST 上传路径的 post-upload 行为对齐。
// 实现由 tasks.Client 适配器提供(main.go 注入),由适配器内部决定
// 各任务的启用条件(如 ClamAV 是否配置)。
type UploadTaskDispatcher interface {
	// EnqueueThumbnail 入队缩略图生成任务(图片/视频/PDF)。
	EnqueueThumbnail(ctx context.Context, nodeID int64, storageID, storagePath, mime string) error
	// EnqueueVirusScan 入队病毒扫描任务(仅配置 ClamAV 后真正入队)。
	EnqueueVirusScan(ctx context.Context, nodeID int64, storageID, storagePath string) error
}

// BlobReferenceCounter 统计引用指定 (storageID, storagePath) 的全部引用数
// (Unscoped 节点排除 excludeNodeID + 版本 + 其他回收站记录)。
// 实现由 repository.RecycleRepository 提供,覆盖写删除旧 blob 前先做引用计数,
// 避免 hash 去重下误删仍被其他文件(含回收站保留期内的软删节点)引用的 blob。
//
// storageID 必须传旧对象所属的后端:同一内容寻址路径在不同后端上是两个不同对象,
// 只按路径计数会把另一后端的同名路径算作引用(对象永不回收),反之也可能在错误的
// 后端上执行删除。
type BlobReferenceCounter interface {
	CountBlobReferences(ctx context.Context, storageID, storagePath string, excludeNodeID int64) (refs int64, err error)
}

// ============================================================================
// DBFileSystem — 基于 DB 元数据 + Storage 内容的 WebDAV 文件系统
// ============================================================================

// DBFileSystem 实现 webdav.FileSystem 接口。
// 元数据从 DB 查询,内容通过 storage layer 读写。
type DBFileSystem struct {
	nodeRepo         repository.NodeRepository
	fileSvc          FileMkdirer
	opSvc            FileOperator
	permSvc          PermissionChecker
	storageMgr       storage.Manager
	defaultStorageID string
	userQuota        UserQuotaManager     // 配额管理(nil 时跳过配额校验)
	blobRefs         BlobReferenceCounter // blob 引用计数(nil 时覆盖写不删旧 blob)
	tasks            UploadTaskDispatcher // 异步任务管线(nil 时 WebDAV 上传不入队扫描/缩略图)
}

// 包级默认依赖:webdav.Handler(handler.go)内部构造 DBFileSystem 时
// 未显式传入配额/引用计数/任务管线依赖,由 main.go 在启动阶段通过
// SetDefaultQuotaManager / SetDefaultBlobReferenceCounter /
// SetDefaultTaskDispatcher 注入。
var (
	defaultQuotaManager UserQuotaManager
	defaultBlobRefs     BlobReferenceCounter
	defaultTasks        UploadTaskDispatcher
)

// SetDefaultQuotaManager 注入默认配额管理依赖(启动阶段调用一次)。
func SetDefaultQuotaManager(q UserQuotaManager) { defaultQuotaManager = q }

// SetDefaultBlobReferenceCounter 注入默认 blob 引用计数依赖(启动阶段调用一次)。
func SetDefaultBlobReferenceCounter(c BlobReferenceCounter) { defaultBlobRefs = c }

// SetDefaultTaskDispatcher 注入默认异步任务管线依赖(启动阶段调用一次)。
// 未注入时 WebDAV 上传的文件不会进入病毒扫描/缩略图任务队列,
// 构成对"启用 ClamAV 后全量文件被扫描"承诺的策略绕过。
func SetDefaultTaskDispatcher(d UploadTaskDispatcher) { defaultTasks = d }

// NewDBFileSystem 创建文件系统实例。
// 配额与 blob 引用计数依赖经包级 SetDefaultQuotaManager /
// SetDefaultBlobReferenceCounter 注入(未注入时分别跳过配额校验
// 与旧 blob 引用计数删除),保持既有构造函数签名不变。
func NewDBFileSystem(
	nodeRepo repository.NodeRepository,
	fileSvc FileMkdirer,
	opSvc FileOperator,
	permSvc PermissionChecker,
	storageMgr storage.Manager,
	defaultStorageID string,
) *DBFileSystem {
	return &DBFileSystem{
		nodeRepo:         nodeRepo,
		fileSvc:          fileSvc,
		opSvc:            opSvc,
		permSvc:          permSvc,
		storageMgr:       storageMgr,
		defaultStorageID: defaultStorageID,
		userQuota:        defaultQuotaManager,
		blobRefs:         defaultBlobRefs,
		tasks:            defaultTasks,
	}
}

// ============================================================================
// userFileSystem — 每请求用户空间路径映射
// ============================================================================

// userFileSystem 在 DBFileSystem 之上为单个请求注入用户空间映射。
//
// WebDAV URL /dav/<username>/<rel> 经 webdav.Handler strip 掉 Prefix
// (/dav/<username>)后,FileSystem 收到的是相对路径 /<rel>。若直接把它当作
// 全局路径查询/写入,会脱离个人空间 /home/<username> 模型:文件被写到全局根,
// 甚至可能命中/覆盖他人文件。
//
// 本包装器把相对路径统一映射为 /home/<username>/<rel>,与 REST 端
// (个人空间根为 /home/<username>)保持一致;admin 访问他人空间时,
// handler 会以目标 username 构造 home,从而按其空间映射。
//
// 包装器逐请求构造(不共享可变状态),天然并发安全。
type userFileSystem struct {
	*DBFileSystem
	home string // 用户空间根路径,如 /home/alice;"/" 表示不做映射
}

// newUserFileSystem 构造带用户空间映射的文件系统。
// username 为空时退化为不做前缀映射(保持根路径语义)。
func newUserFileSystem(fs *DBFileSystem, username string) *userFileSystem {
	home := "/"
	if username != "" {
		home = pkgpath.Join("/home", username)
	}
	return &userFileSystem{DBFileSystem: fs, home: home}
}

// fullPath 将 WebDAV 相对路径映射为用户空间内的全局虚拟路径。
// 逐段解析并就地消化 "..",保证结果永远落在 home 之下(防御性防止路径穿越;
// net/http 虽会先清理 URL,但 FileSystem 层不应依赖上层已清理)。
func (u *userFileSystem) fullPath(name string) string {
	name = pkgpath.Normalize(name)
	if u.home == "/" {
		return name
	}
	parts := make([]string, 0, 8)
	for _, seg := range strings.Split(strings.Trim(name, "/"), "/") {
		switch seg {
		case "", ".":
			continue
		case "..":
			if len(parts) > 0 {
				parts = parts[:len(parts)-1]
			}
		default:
			parts = append(parts, seg)
		}
	}
	if len(parts) == 0 {
		return u.home
	}
	return u.home + "/" + strings.Join(parts, "/")
}

// isSpaceRoot 判断 WebDAV 相对路径是否为用户空间根("/")。
// 映射后空间根即 /home/<username>,需保留 DBFileSystem 原本对 "/" 的保护语义,
// 避免客户端通过 WebDAV 直接删除/覆写/重命名个人空间根。
func isSpaceRoot(name string) bool {
	return pkgpath.Normalize(name) == "/"
}

// Mkdir 映射路径后委托 DBFileSystem.Mkdir。
func (u *userFileSystem) Mkdir(ctx context.Context, name string, perm os.FileMode) error {
	if isSpaceRoot(name) {
		return os.ErrExist
	}
	return u.DBFileSystem.Mkdir(ctx, u.fullPath(name), perm)
}

// Stat 映射路径后委托 DBFileSystem.Stat。
func (u *userFileSystem) Stat(ctx context.Context, name string) (os.FileInfo, error) {
	return u.DBFileSystem.Stat(ctx, u.fullPath(name))
}

// OpenFile 映射路径后委托 DBFileSystem.OpenFile。
// 空间根仅允许只读打开(PROPFIND 根目录),禁止写入。
func (u *userFileSystem) OpenFile(ctx context.Context, name string, flag int, perm os.FileMode) (webdav.File, error) {
	if isSpaceRoot(name) && flag&(os.O_WRONLY|os.O_RDWR) != 0 {
		return nil, os.ErrPermission
	}
	return u.DBFileSystem.OpenFile(ctx, u.fullPath(name), flag, perm)
}

// RemoveAll 映射路径后委托 DBFileSystem.RemoveAll。
func (u *userFileSystem) RemoveAll(ctx context.Context, name string) error {
	if isSpaceRoot(name) {
		return os.ErrInvalid
	}
	return u.DBFileSystem.RemoveAll(ctx, u.fullPath(name))
}

// Rename 映射源/目标路径后委托 DBFileSystem.Rename。
func (u *userFileSystem) Rename(ctx context.Context, oldName, newName string) error {
	if isSpaceRoot(oldName) {
		return os.ErrInvalid
	}
	return u.DBFileSystem.Rename(ctx, u.fullPath(oldName), u.fullPath(newName))
}

// 编译期接口断言:包装器同样满足 webdav.FileSystem。
var _ webdav.FileSystem = (*userFileSystem)(nil)

// ============================================================================
// Content-Length 上下文传递
// ============================================================================

// WithContentLength 将请求 Content-Length 注入 context。
// 由 main.go 的 WebDAV 挂载点包装中间件调用,
// 供 openWrite 在 PUT 中断时校验已写字节数与声明长度是否一致。
func WithContentLength(ctx context.Context, n int64) context.Context {
	return context.WithValue(ctx, ctxKey("webdav_content_length"), n)
}

// ContentLengthFromContext 从 context 中读取请求 Content-Length。
// 第二个返回值为 false 表示未注入(如 chunked 传输),不做长度校验。
func ContentLengthFromContext(ctx context.Context) (int64, bool) {
	if v, ok := ctx.Value(ctxKey("webdav_content_length")).(int64); ok {
		return v, true
	}
	return 0, false
}

// ============================================================================
// Mkdir — 创建目录
// ============================================================================

// Mkdir 创建目录,委托 FileService.Mkdir,需要 Upload 权限。
func (fs *DBFileSystem) Mkdir(ctx context.Context, name string, perm os.FileMode) error {
	name = pkgpath.Normalize(name)
	if name == "/" {
		return os.ErrExist
	}

	user := UserFromContext(ctx)
	parentPath := pkgpath.Dir(name)
	dirName := pkgpath.Base(name)

	_, err := fs.fileSvc.Mkdir(ctx, user, parentPath, dirName)
	return toOsError(err)
}

// ============================================================================
// Stat — 获取文件/目录信息
// ============================================================================

// Stat 返回指定路径的文件信息,元数据从 DB 查询。
// 根路径 "/" 返回虚拟根目录。
func (fs *DBFileSystem) Stat(ctx context.Context, name string) (os.FileInfo, error) {
	name = pkgpath.Normalize(name)

	// 根路径:返回虚拟根目录
	if name == "/" {
		user := UserFromContext(ctx)
		return &nodeFileInfo{
			node: &models.Node{
				Name:    "/",
				Path:    "/",
				IsDir:   true,
				OwnerID: user.UserID,
			},
		}, nil
	}

	node, err := fs.nodeRepo.FindByPath(ctx, name)
	if err != nil {
		return nil, toOsError(err)
	}
	// 权限校验:有 Read 或 Write 任一即可取到元数据。
	// 只校验 Read 会让"仅被授予 Write(无 Read)"的用户无法经 WebDAV 覆盖写
	// (PUT 前 x/net/webdav 会先 Stat 探测目标),与 REST 的 PermWrite 口径冲突;
	// 而"仅 Write"应允许操作。两者都无则拒绝(被收窄的节点不可探测)。
	user := UserFromContext(ctx)
	if err := fs.permSvc.Check(ctx, user, node.Path, service.PermRead); err != nil {
		if werr := fs.permSvc.Check(ctx, user, node.Path, service.PermWrite); werr != nil {
			return nil, toOsError(err)
		}
	}
	return &nodeFileInfo{node: node}, nil
}

// ============================================================================
// OpenFile — 打开文件(读/写)
// ============================================================================

// OpenFile 根据 flag 判断读或写模式:
//   - 读模式(os.O_RDONLY): 从 storage 获取内容流,返回 webdavReadFile/webdavDirFile。
//   - 写模式(os.O_WRONLY|os.O_RDWR): 流式写入 storage,返回 webdavWriteFile。
func (fs *DBFileSystem) OpenFile(ctx context.Context, name string, flag int, perm os.FileMode) (webdav.File, error) {
	name = pkgpath.Normalize(name)

	isWrite := flag&(os.O_WRONLY|os.O_RDWR) != 0

	// 根目录:只读
	if name == "/" {
		if isWrite {
			return nil, os.ErrPermission
		}
		return fs.openDir(ctx, nil)
	}

	if isWrite {
		return fs.openWrite(ctx, name)
	}
	return fs.openRead(ctx, name)
}

// ============================================================================
// RemoveAll — 删除文件/目录
// ============================================================================

// RemoveAll 软删除(进回收站),委托 OperationService.Delete。
func (fs *DBFileSystem) RemoveAll(ctx context.Context, name string) error {
	name = pkgpath.Normalize(name)
	if name == "/" {
		return os.ErrInvalid
	}

	user := UserFromContext(ctx)
	return toOsError(fs.opSvc.Delete(ctx, user, []string{name}))
}

// ============================================================================
// Rename — 重命名/移动
// ============================================================================

// Rename 重命名或移动文件/目录。
// 同目录:委托 OperationService.Rename。
// 跨目录:委托 OperationService.Move + Rename。
func (fs *DBFileSystem) Rename(ctx context.Context, oldName, newName string) error {
	oldName = pkgpath.Normalize(oldName)
	newName = pkgpath.Normalize(newName)

	if oldName == newName {
		return nil
	}
	if oldName == "/" {
		return os.ErrInvalid
	}

	user := UserFromContext(ctx)
	oldParent := pkgpath.Dir(oldName)
	newParent := pkgpath.Dir(newName)
	newBase := pkgpath.Base(newName)

	if oldParent == newParent {
		// 同目录:直接重命名
		_, err := fs.opSvc.Rename(ctx, user, oldName, newBase)
		return toOsError(err)
	}

	// 跨目录:先移动到目标目录,再重命名
	if err := fs.opSvc.Move(ctx, user, []string{oldName}, newParent); err != nil {
		return toOsError(err)
	}

	// 如果名称也变了,再重命名
	originalName := pkgpath.Base(oldName)
	if newBase != originalName {
		movedPath := pkgpath.Join(newParent, originalName)
		_, err := fs.opSvc.Rename(ctx, user, movedPath, newBase)
		return toOsError(err)
	}

	return nil
}

// ============================================================================
// openRead — 打开文件/目录用于读取
// ============================================================================

// openRead 打开文件或目录用于读取。
// 目录返回 webdavDirFile,文件返回 webdavReadFile。
func (fs *DBFileSystem) openRead(ctx context.Context, name string) (webdav.File, error) {
	user := UserFromContext(ctx)

	// 权限校验:Read
	if err := fs.permSvc.Check(ctx, user, name, service.PermRead); err != nil {
		return nil, toOsError(err)
	}

	node, err := fs.nodeRepo.FindByPath(ctx, name)
	if err != nil {
		return nil, toOsError(err)
	}

	if node.IsDir {
		return fs.openDir(ctx, node)
	}

	// 文件:打开存储读取流
	if node.StoragePath == nil {
		return nil, os.ErrNotExist
	}

	st, err := fs.storageMgr.Get(node.StorageID)
	if err != nil {
		return nil, fmt.Errorf("webdav: get storage %s: %w", node.StorageID, err)
	}

	return &webdavReadFile{
		ctx:     ctx,
		node:    node,
		storage: st,
	}, nil
}

// ============================================================================
// openDir — 打开目录(含子项预加载)
// ============================================================================

// openDir 打开目录并预加载子项列表。
// node 为 nil 时表示根目录。
func (fs *DBFileSystem) openDir(ctx context.Context, node *models.Node) (webdav.File, error) {
	if node == nil {
		// 根目录:尝试查找根节点
		root, err := fs.nodeRepo.FindByPath(ctx, "/")
		if err == nil && root != nil {
			node = root
		} else {
			node = &models.Node{Name: "/", Path: "/", IsDir: true}
		}
	}

	// 预加载子项:分页拉取全部,直到取空(PROPFIND 需完整目录列表)。
	var children []*models.Node
	if node.ID != 0 {
		nodes, err := fs.listAllChildren(ctx, node.ID)
		if err != nil {
			return nil, toOsError(err)
		}
		children = nodes
	}

	// 转换为 []os.FileInfo
	infos := make([]os.FileInfo, len(children))
	for i, c := range children {
		infos[i] = &nodeFileInfo{node: c}
	}

	return &webdavDirFile{node: node, children: infos}, nil
}

// listAllChildren 分页拉取指定目录的全部子项。
// PROPFIND 需要完整目录列表,单页 500 条会静默截断大目录,故循环翻页直到取空。
func (fs *DBFileSystem) listAllChildren(ctx context.Context, parentID int64) ([]*models.Node, error) {
	const pageSize = 500
	var all []*models.Node
	for page := 1; ; page++ {
		nodes, total, err := fs.nodeRepo.FindByParent(ctx, &parentID, repository.ListOptions{
			Page:     page,
			PageSize: pageSize,
			Sort:     "name",
			Order:    "asc",
		})
		if err != nil {
			return nil, err
		}
		all = append(all, nodes...)
		// 取空、已覆盖 total、或本页不足一页,均说明已到末尾。
		if len(nodes) == 0 || int64(len(all)) >= total || len(nodes) < pageSize {
			break
		}
	}
	return all, nil
}

// ============================================================================
// openWrite — 打开文件用于写入(流式)
// ============================================================================

// openWrite 创建一个流式写入的文件。
// 使用 io.Pipe 实现边收边写,避免全量缓冲内存。
// 写完算 sha256,落库元数据。覆盖时旧内容暂留(版本管理由上层处理)。
func (fs *DBFileSystem) openWrite(ctx context.Context, name string) (webdav.File, error) {
	user := UserFromContext(ctx)

	parentPath := pkgpath.Dir(name)
	fileName := pkgpath.Base(name)

	// 权限校验:Upload
	if err := fs.permSvc.Check(ctx, user, parentPath, service.PermUpload); err != nil {
		return nil, toOsError(err)
	}

	// 查找父目录
	parent, err := fs.nodeRepo.FindByPath(ctx, parentPath)
	if err != nil {
		return nil, toOsError(err)
	}
	if !parent.IsDir {
		return nil, os.ErrInvalid
	}

	// 获取存储后端
	storageID := parent.StorageID
	if storageID == "" {
		storageID = fs.defaultStorageID
	}
	st, err := fs.storageMgr.Get(storageID)
	if err != nil {
		return nil, fmt.Errorf("webdav: get storage %s: %w", storageID, err)
	}

	// 检查是否已存在(覆盖)
	existing, _ := fs.nodeRepo.FindByPath(ctx, name)
	// 覆盖写:除父目录 Upload 外,还要求对目标文件自身有 Write 权限。
	// 父目录 Upload 只说明"可以在该目录创建文件";覆盖已有文件是修改行为,
	// 必须走 Write 位(与 REST 的 PUT /files/content 口径一致),否则
	// "只授予上传位"的目录里,他人文件可被静默替换。
	if existing != nil {
		if err := fs.permSvc.Check(ctx, user, existing.Path, service.PermWrite); err != nil {
			return nil, toOsError(err)
		}
	}

	// 生成临时存储路径
	tempID, err := id.Next()
	if err != nil {
		return nil, fmt.Errorf("webdav: generate temp id: %w", err)
	}
	tempPath := fmt.Sprintf("blobs/tmp/%d", tempID)

	// 推断 MIME 类型
	ext, mimeType := mimeAndExt(fileName)

	// 配额限额(nil 注入时跳过配额校验)
	var quotaLimit int64
	if fs.userQuota != nil {
		if u, findErr := fs.userQuota.FindByID(ctx, user.UserID); findErr == nil && u != nil {
			quotaLimit = u.QuotaBytes
		}
	}

	// 请求声明的 Content-Length(-1 表示未注入/chunked,不做长度校验)
	expectedSize, hasExpectedSize := ContentLengthFromContext(ctx)

	// 创建管道
	pr, pw := io.Pipe()
	done := make(chan struct{})

	file := &webdavWriteFile{
		pw:           pw,
		done:         done,
		name:         fileName,
		expectedSize: -1,
	}
	if hasExpectedSize {
		file.expectedSize = expectedSize
	}

	// 启动 goroutine:流式写入存储 + 计算 SHA256 + 落库元数据
	go func() {
		defer close(done)

		h := sha256.New()
		tr := io.TeeReader(pr, h)

		// 流式写入存储
		putErr := st.Put(ctx, tempPath, tr, -1, mimeType)
		pr.Close()
		if putErr != nil {
			_ = st.Delete(ctx, tempPath)
			file.err = putErr
			logger.Warn("webdav: write file to storage failed",
				zap.String("path", name),
				zap.String("tempPath", tempPath),
				zap.Error(putErr))
			return
		}

		// ---- 配额校验/预扣(在移动 blob 等破坏性操作之前)----
		// 新建:按完整大小原子预扣;覆盖:按增量原子预扣(delta<=0 走释放)。
		if fs.userQuota != nil {
			if existing != nil {
				delta := file.size - existing.SizeBytes
				if delta > 0 {
					ok, qErr := fs.userQuota.TryIncreaseUsedBytes(ctx, user.UserID, delta, quotaLimit)
					if qErr != nil || !ok {
						_ = st.Delete(ctx, tempPath)
						file.err = errQuotaExceeded
						markQuotaExceeded(ctx)
						logger.Warn("webdav: overwrite quota exceeded",
							zap.String("path", name), zap.Int64("delta", delta))
						return
					}
				}
			} else {
				ok, qErr := fs.userQuota.TryIncreaseUsedBytes(ctx, user.UserID, file.size, quotaLimit)
				if qErr != nil || !ok {
					_ = st.Delete(ctx, tempPath)
					file.err = errQuotaExceeded
					markQuotaExceeded(ctx)
					logger.Warn("webdav: upload quota exceeded",
						zap.String("path", name), zap.Int64("size", file.size))
					return
				}
			}
		}

		// 计算 SHA256
		sha := hex.EncodeToString(h.Sum(nil))
		file.sha = sha

		// 移动到内容寻址路径(统一无后缀格式,与 upload_service.blobPath 一致,
		// 确保同一内容全局只存一份 blob;MIME/扩展名由节点元数据决定)
		finalPath := blobPath(sha)
		if moveErr := st.Move(ctx, tempPath, finalPath); moveErr != nil {
			// Move 失败有两种可能,必须区分:
			//   a) 目标已存在(秒传去重命中) → 去重语义,删临时文件后继续建节点
			//      指向已存在的 blob 是安全的;
			//   b) 真实故障(S3 分段复制失败/存储后端异常等) → 目标并不存在,
			//      若继续建节点会造成"上传成功但内容缺失"的假成功(节点 404)。
			// 用 Stat 区分:b 失败时标记上传错误,不落库。
			if _, statErr := st.Stat(ctx, finalPath); statErr == nil {
				_ = st.Delete(ctx, tempPath)
			} else {
				logger.Error("webdav: move blob to content path failed",
					zap.String("temp", tempPath), zap.String("final", finalPath),
					zap.String("move_err", moveErr.Error()), zap.Error(statErr))
				_ = st.Delete(ctx, tempPath)
				file.err = errStorageWrite
				return
			}
		}

		// 创建或更新节点
		if existing != nil {
			// 覆盖:更新节点元数据(oldSize 供缩小释放配额使用)
			oldStoragePath := existing.StoragePath
			oldSize := existing.SizeBytes
			existing.SizeBytes = file.size
			finalPathCopy := finalPath
			existing.StoragePath = &finalPathCopy
			shaCopy := sha
			existing.SHA256 = &shaCopy
			mimeCopy := mimeType
			existing.Mime = &mimeCopy
			extCopy := ext
			existing.Ext = &extCopy
			existing.UpdatedAt = time.Now()
			if updateErr := fs.nodeRepo.Update(ctx, existing); updateErr != nil {
				file.err = updateErr
				// 回滚预扣的配额增量
				if fs.userQuota != nil && file.size-oldSize > 0 {
					_ = fs.userQuota.IncrementUsedBytes(ctx, user.UserID, -(file.size - oldSize))
				}
				logger.Warn("webdav: update node failed",
					zap.String("path", name),
					zap.Error(updateErr))
				return
			}
			// 覆盖缩小:释放差值配额(delta < 0;delta > 0 已在上方预扣)
			if fs.userQuota != nil && file.size-oldSize < 0 {
				_ = fs.userQuota.IncrementUsedBytes(ctx, user.UserID, file.size-oldSize)
			}
			// 删除旧存储内容:先做引用计数(hash 去重下同一 blob 可能被
			// 其他节点/版本/回收站记录引用,且**仅限同一存储后端**——内容寻址路径
			// 在不同后端上是两个不同对象),归零才物理删除。
			// 排除自身节点:覆盖写时节点即将改指新 blob 路径,不应把自己算作
			// 旧路径的引用(否则旧 blob 永远无法回收)。
			if oldStoragePath != nil && *oldStoragePath != finalPath {
				// 旧对象属于节点自身所在的存储后端(节点被移动过时可能与写入目标不同),
				// 计数与删除都必须按它自己的后端进行,否则会在错误的存储上查/删。
				oldStorageID := storageID
				if existing != nil && existing.StorageID != "" {
					oldStorageID = existing.StorageID
				}
				oldStore, oldStoreErr := fs.storageMgr.Get(oldStorageID)
				if oldStoreErr != nil {
					logger.Warn("webdav: get storage for old blob failed, keep old blob",
						zap.String("storage_id", oldStorageID), zap.Error(oldStoreErr))
					oldStore = nil
				}
				if fs.blobRefs != nil && oldStore != nil {
					excludeID := int64(0)
					if existing != nil {
						excludeID = existing.ID
					}
					refs, refErr := fs.blobRefs.CountBlobReferences(ctx, oldStorageID, *oldStoragePath, excludeID)
					switch {
					case refErr != nil:
						logger.Warn("webdav: count old blob refs failed, keep old blob",
							zap.String("path", *oldStoragePath), zap.Error(refErr))
					case refs == 0:
						_ = oldStore.Delete(ctx, *oldStoragePath)
					default:
						logger.Info("webdav: old blob still referenced, skipping deletion",
							zap.String("path", *oldStoragePath), zap.Int64("refs", refs))
					}
				}
			}
			file.node = existing
		} else {
			// 新建:创建文件节点
			nodeID, err := id.Next()
			if err != nil {
				file.err = err
				if fs.userQuota != nil {
					_ = fs.userQuota.IncrementUsedBytes(ctx, user.UserID, -file.size) // 释放预扣配额
				}
				return
			}
			finalPathCopy := finalPath
			shaCopy := sha
			mimeCopy := mimeType
			extCopy := ext
			parentID := parent.ID
			node := &models.Node{
				ID:          nodeID,
				ParentID:    &parentID,
				Name:        fileName,
				Path:        name,
				IsDir:       false,
				SizeBytes:   file.size,
				StoragePath: &finalPathCopy,
				StorageID:   storageID,
				Mime:        &mimeCopy,
				Ext:         &extCopy,
				SHA256:      &shaCopy,
				OwnerID:     user.UserID,
			}
			if createErr := fs.nodeRepo.Create(ctx, node); createErr != nil {
				file.err = createErr
				if fs.userQuota != nil {
					_ = fs.userQuota.IncrementUsedBytes(ctx, user.UserID, -file.size) // 释放预扣配额
				}
				logger.Warn("webdav: create node failed",
					zap.String("path", name),
					zap.Error(createErr))
				return
			}
			file.node = node
		}

		// 接入异步任务管线(病毒扫描/缩略图),与 REST 上传路径行为对齐。
		// 入队失败仅告警不影响上传结果;未注入 dispatcher 时跳过
		// (未注入意味着部署方未配置 ClamAV/缩略图任务)。
		if fs.tasks != nil && file.node != nil {
			tCtx := context.WithoutCancel(ctx)
			nodeID := file.node.ID
			sid := storageID
			spath := finalPath
			mimeC := mimeType
			if err := fs.tasks.EnqueueThumbnail(tCtx, nodeID, sid, spath, mimeC); err != nil {
				logger.Warn("webdav: enqueue thumbnail failed", zap.Error(err))
			}
			if err := fs.tasks.EnqueueVirusScan(tCtx, nodeID, sid, spath); err != nil {
				logger.Warn("webdav: enqueue virus scan failed", zap.Error(err))
			}
		}
	}()

	return file, nil
}

// ============================================================================
// nodeFileInfo — 实现 os.FileInfo
// ============================================================================

// nodeFileInfo 包装 models.Node 实现 os.FileInfo 接口。
type nodeFileInfo struct {
	node *models.Node
}

func (fi *nodeFileInfo) Name() string { return fi.node.Name }
func (fi *nodeFileInfo) Size() int64  { return fi.node.SizeBytes }
func (fi *nodeFileInfo) Mode() os.FileMode {
	if fi.node.IsDir {
		return os.ModeDir | 0755
	}
	return 0644
}
func (fi *nodeFileInfo) ModTime() time.Time { return fi.node.UpdatedAt }
func (fi *nodeFileInfo) IsDir() bool        { return fi.node.IsDir }
func (fi *nodeFileInfo) Sys() interface{}   { return fi.node }

// ETag 实现 webdav.ETager,为 PROPFIND(getetag)与 GET/PUT 条件请求
// (If-None-Match / If-Match)提供稳定的校验器。
//
//   - 文件有 sha256 时返回强 ETag `"<sha256>"`(内容寻址,内容变则 ETag 变);
//   - 无 sha256(如目录/虚拟节点/写入中的文件)返回弱 ETag `W/"<size>-<mtime>"`;
//   - 目录不参与 getetag(库层 dir:false),返回 ErrNotImplemented 回退默认实现。
//
// 返回错 webdav.ErrNotImplemented 时库层会忽略并回退到内置 ModTime+Size 校验器。
func (fi *nodeFileInfo) ETag(ctx context.Context) (string, error) {
	if fi.node == nil || fi.node.IsDir {
		return "", webdav.ErrNotImplemented
	}
	if fi.node.SHA256 != nil && *fi.node.SHA256 != "" {
		return `"` + *fi.node.SHA256 + `"`, nil
	}
	return fmt.Sprintf(`W/"%x-%x"`, fi.node.SizeBytes, fi.node.UpdatedAt.UnixNano()), nil
}

// 编译期断言:nodeFileInfo 实现 webdav 可选接口 ETager。
var _ webdav.ETager = (*nodeFileInfo)(nil)

// ============================================================================
// webdavReadFile — 文件读取实现
// ============================================================================

// webdavReadFile 实现只读的 webdav.File。
// 内容从 storage 层流式读取,支持 Seek(http.ServeContent 需要)。
type webdavReadFile struct {
	ctx     context.Context
	node    *models.Node
	storage storage.Storage
	reader  io.ReadCloser
	offset  int64
}

func (f *webdavReadFile) Close() error {
	if f.reader != nil {
		return f.reader.Close()
	}
	return nil
}

func (f *webdavReadFile) Read(p []byte) (int, error) {
	if f.reader == nil {
		// 懒打开:按当前 offset 打开读取流
		var rc io.ReadCloser
		var err error
		if f.offset == 0 {
			rc, _, err = f.storage.Get(f.ctx, *f.node.StoragePath)
		} else {
			rc, err = f.storage.RangeGet(f.ctx, *f.node.StoragePath, f.offset, -1)
		}
		if err != nil {
			return 0, err
		}
		f.reader = rc
	}
	n, err := f.reader.Read(p)
	f.offset += int64(n)
	return n, err
}

func (f *webdavReadFile) Seek(offset int64, whence int) (int64, error) {
	switch whence {
	case io.SeekStart:
		f.offset = offset
	case io.SeekCurrent:
		f.offset += offset
	case io.SeekEnd:
		f.offset = f.node.SizeBytes + offset
	default:
		return 0, os.ErrInvalid
	}
	if f.offset < 0 {
		f.offset = 0
		return 0, os.ErrInvalid
	}
	// 关闭当前 reader,下次 Read 时按新 offset 重新打开
	if f.reader != nil {
		f.reader.Close()
		f.reader = nil
	}
	return f.offset, nil
}

func (f *webdavReadFile) Write(p []byte) (int, error) {
	return 0, os.ErrPermission
}

func (f *webdavReadFile) Readdir(count int) ([]os.FileInfo, error) {
	return nil, os.ErrInvalid
}

func (f *webdavReadFile) Stat() (os.FileInfo, error) {
	return &nodeFileInfo{node: f.node}, nil
}

// ============================================================================
// webdavWriteFile — 文件写入实现(流式)
// ============================================================================

// webdavWriteFile 实现只写的 webdav.File。
// 使用 io.Pipe 将写入数据流式传递给后台 goroutine,
// goroutine 负责写入存储、计算 SHA256、落库元数据。
type webdavWriteFile struct {
	pw     *io.PipeWriter
	done   chan struct{}
	err    error
	size   int64
	sha    string
	name   string
	node   *models.Node
	closed bool
	// expectedSize 为请求声明的 Content-Length;-1 表示未注入(不校验)。
	// Close 时已写字节数与声明不一致,说明客户端中断传输,
	// 管道以 ErrUnexpectedEOF 关闭,半截文件不会写入存储、不会落库。
	expectedSize int64
}

func (f *webdavWriteFile) Close() error {
	if f.closed {
		return nil
	}
	f.closed = true
	if f.expectedSize >= 0 && f.size != f.expectedSize {
		f.pw.CloseWithError(io.ErrUnexpectedEOF)
		<-f.done
		if f.err == nil {
			f.err = io.ErrUnexpectedEOF
		}
		logger.Warn("webdav: PUT body size mismatch, discarding partial file",
			zap.String("name", f.name),
			zap.Int64("written", f.size),
			zap.Int64("expected", f.expectedSize))
		return f.err
	}
	f.pw.Close()
	<-f.done
	return f.err
}

func (f *webdavWriteFile) Read(p []byte) (int, error) {
	return 0, os.ErrInvalid
}

func (f *webdavWriteFile) Seek(offset int64, whence int) (int64, error) {
	return 0, os.ErrInvalid
}

func (f *webdavWriteFile) Write(p []byte) (int, error) {
	if f.closed {
		return 0, os.ErrClosed
	}
	n, err := f.pw.Write(p)
	f.size += int64(n)
	if err != nil {
		// 管道写入失败说明底层写入 goroutine 已提前结束(配额不足 / 存储失败)。
		// 必须等它收尾:该 goroutine 在退出前才会写入 file.err 与配额失败标记,
		// 而库层在 io.Copy 失败时**直接返回 405、不会调用 Close()**
		// (见 handler.go 的 statusCapture 注释)。不等待就会出现"库层已经以 405
		// 返回、真实原因还没写下来"的竞态,客户端只能看到"方法不支持"。
		<-f.done
		if f.err != nil {
			return n, f.err
		}
	}
	return n, err
}

func (f *webdavWriteFile) Readdir(count int) ([]os.FileInfo, error) {
	return nil, os.ErrInvalid
}

func (f *webdavWriteFile) Stat() (os.FileInfo, error) {
	return &nodeFileInfo{
		node: &models.Node{
			Name:      f.name,
			SizeBytes: f.size,
			IsDir:     false,
			UpdatedAt: time.Now(),
		},
	}, nil
}

// ============================================================================
// webdavDirFile — 目录读取实现
// ============================================================================

// webdavDirFile 实现只读的 webdav.File,用于目录。
// 子项在打开时预加载,支持 Readdir 用于 PROPFIND。
type webdavDirFile struct {
	node     *models.Node
	children []os.FileInfo
	pos      int
}

func (f *webdavDirFile) Close() error { return nil }

func (f *webdavDirFile) Read(p []byte) (int, error) {
	return 0, os.ErrInvalid
}

func (f *webdavDirFile) Seek(offset int64, whence int) (int64, error) {
	return 0, os.ErrInvalid
}

func (f *webdavDirFile) Write(p []byte) (int, error) {
	return 0, os.ErrPermission
}

func (f *webdavDirFile) Readdir(count int) ([]os.FileInfo, error) {
	old := f.pos
	if old >= len(f.children) {
		if count > 0 {
			return nil, io.EOF
		}
		return nil, nil
	}
	if count > 0 {
		f.pos += count
		if f.pos > len(f.children) {
			f.pos = len(f.children)
		}
	} else {
		f.pos = len(f.children)
		old = 0
	}
	return f.children[old:f.pos], nil
}

func (f *webdavDirFile) Stat() (os.FileInfo, error) {
	return &nodeFileInfo{node: f.node}, nil
}

// ============================================================================
// 编译期接口断言
// ============================================================================

var (
	_ webdav.FileSystem = (*DBFileSystem)(nil)
	_ webdav.File       = (*webdavReadFile)(nil)
	_ webdav.File       = (*webdavWriteFile)(nil)
	_ webdav.File       = (*webdavDirFile)(nil)
	_ os.FileInfo       = (*nodeFileInfo)(nil)
)

// ============================================================================
// 辅助函数
// ============================================================================

// mimeAndExt 由文件名推断扩展名与 MIME 类型。
func mimeAndExt(name string) (ext, mimeType string) {
	ext = strings.ToLower(pkgpath.Ext(name))
	if ext == "" {
		return "", pkglmime.DefaultMIME
	}
	if t := stdmime.TypeByExtension(ext); t != "" {
		return ext, t
	}
	return ext, pkglmime.DefaultMIME
}

// blobPath 返回内容寻址存储路径: blobs/<sha[:2]>/<sha>(无扩展名)。
// 与 upload_service.blobPath 保持一致——同一 sha 恒定映射同一路径,
// 是 hash 去重/秒传共享同一 blob 的前提;扩展名与 MIME 由节点元数据决定。
func blobPath(sha string) string {
	if len(sha) >= 2 {
		return "blobs/" + sha[:2] + "/" + sha
	}
	return "blobs/" + sha
}
