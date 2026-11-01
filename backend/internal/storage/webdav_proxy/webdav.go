// Package webdav_proxy 提供基于 HTTP 的 WebDAV 客户端 Storage 驱动实现。
// 将远端 WebDAV 服务挂载为一个存储后端,支持流式读写与分片上传。
// 分片上传的临时分片存储在远端 WebDAV 的 .uploads/<uploadID>/ 目录下,
// CompleteMultipart 时流式拼接(逐分片 GET → PUT 管道)。
package webdav_proxy

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"path"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"scloud/internal/storage"
)

// ============================================================================
// WebDAVConfig — WebDAV 驱动配置
// ============================================================================

// WebDAVConfig WebDAV 中转存储的驱动配置。
// 凭证字段(Password)在存入 DB 时已加密,Manager 解密后注入此结构。
type WebDAVConfig struct {
	URL      string `json:"url"`      // WebDAV 服务基础 URL,如 https://dav.example.com/
	Username string `json:"username"` // 用户名
	Password string `json:"password"` // 密码
}

// ============================================================================
// WebDAVStorage — WebDAV 中转 Storage 实现
// ============================================================================

// WebDAVStorage 将远端 WebDAV 服务作为后端的存储驱动。
type WebDAVStorage struct {
	baseURL  *url.URL
	username string
	password string
	client   *http.Client
	// mu 保护 uploads 与 finished 的并发访问。
	mu      sync.Mutex
	uploads map[string]*webdavUploadSession
	// finished 记录已 complete/abort 的 uploadID,用于拒绝迟到的 PutPart,
	// 避免远端已清理的 .uploads/<uploadID>/ 目录被重新创建产生孤儿。
	finished map[string]time.Time
}

// webdavUploadSession 记录一次分片上传会话的元数据。
type webdavUploadSession struct {
	targetPath string       // 目标对象路径
	parts      map[int]bool // 已上传的分片序号集合
	initiated  time.Time    // 创建时间
}

// init 注册 webdav 驱动工厂到 storage 包的全局注册表。
// 调用方需通过 blank import "scloud/internal/storage/webdav_proxy" 触发注册。
func init() {
	storage.RegisterDriver(storage.DriverWebDAV, func(ctx context.Context, cfg map[string]any) (storage.Storage, error) {
		webdavCfg := WebDAVConfig{
			URL:      storage.GetString(cfg, "url"),
			Username: storage.GetString(cfg, "username"),
			Password: storage.GetString(cfg, "password"),
		}
		return New(webdavCfg)
	})
}

// New 创建一个 WebDAV 中转存储实例。
func New(cfg WebDAVConfig) (*WebDAVStorage, error) {
	if cfg.URL == "" {
		return nil, errors.New("webdav: url is required")
	}
	u, err := url.Parse(cfg.URL)
	if err != nil {
		return nil, fmt.Errorf("webdav: parse url: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, errors.New("webdav: url must be http or https")
	}
	// 出站地址校验(含云元数据地址拒绝):该 URL 由管理员配置,
	// 且驱动会把 Basic 凭据发往它指向的服务器。
	if err := storage.CheckEndpointURL(cfg.URL); err != nil {
		return nil, err
	}
	return &WebDAVStorage{
		baseURL:  u,
		username: cfg.Username,
		password: cfg.Password,
		client:   &http.Client{Transport: webdavTransport()},
		uploads:  make(map[string]*webdavUploadSession),
		finished: make(map[string]time.Time),
	}, nil
}

// webdavTransport 为 WebDAV 驱动构造 HTTP Transport。
//
// 为什么不用 http.Client.Timeout:该驱动的 Put/Get 承载大文件流式传输,
// 整体超时会在传输中途打断长任务(且任务侧此前未配 asynq.Timeout,
// 远端挂起会永久占用 worker)。这里只约束建连 / TLS 握手 / 响应头 / 空闲连接,
// 实际数据传输与取消仍由调用方 context 控制。
func webdavTransport() *http.Transport {
	return &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialContext: (&net.Dialer{
			Timeout:   10 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
		ExpectContinueTimeout: time.Second,
		IdleConnTimeout:       90 * time.Second,
		MaxIdleConnsPerHost:   8,
	}
}

// finishedUploadTTL 完成标记的保留时长,超时后清理,避免 finished 无界增长。
const finishedUploadTTL = time.Hour

// markFinished 记录 uploadID 已结束(complete/abort)。
func (s *WebDAVStorage) markFinished(uploadID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.finished == nil {
		s.finished = make(map[string]time.Time)
	}
	now := time.Now()
	s.finished[uploadID] = now
	if len(s.finished) > 4096 {
		for id, t := range s.finished {
			if now.Sub(t) > finishedUploadTTL {
				delete(s.finished, id)
			}
		}
	}
}

// isFinished 判断 uploadID 是否已结束(过期条目顺带清理)。
func (s *WebDAVStorage) isFinished(uploadID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.finished[uploadID]
	if !ok {
		return false
	}
	if time.Since(t) > finishedUploadTTL {
		delete(s.finished, uploadID)
		return false
	}
	return true
}

// ============================================================================
// PROPFIND XML 结构定义
// ============================================================================

// propfindBody PROPFIND 请求体,请求所有需要的属性。
const propfindBody = `<?xml version="1.0" encoding="utf-8"?>` +
	`<propfind xmlns="DAV:">` +
	`<prop>` +
	`<getcontentlength/>` +
	`<getlastmodified/>` +
	`<getetag/>` +
	`<getcontenttype/>` +
	`<resourcetype/>` +
	`</prop>` +
	`</propfind>`

// multistatus PROPFIND 响应根元素。
type multistatus struct {
	XMLName   xml.Name           `xml:"multistatus"`
	Responses []propfindResponse `xml:"response"`
}

// propfindResponse PROPFIND 响应中的单个资源。
type propfindResponse struct {
	Href     string             `xml:"href"`
	Propstat []propfindPropstat `xml:"propstat"`
}

// propfindPropstat 属性状态。
type propfindPropstat struct {
	Prop   propfindProp `xml:"prop"`
	Status string       `xml:"status"`
}

// propfindProp WebDAV 属性集合。
type propfindProp struct {
	ContentLength *int64  `xml:"getcontentlength"`
	LastModified  *string `xml:"getlastmodified"`
	ETag          *string `xml:"getetag"`
	ContentType   *string `xml:"getcontenttype"`
	ResourceType  *struct {
		Collection *xml.Name `xml:"collection"`
	} `xml:"resourcetype"`
}

// propfindEntry 解析后的 PROPFIND 条目。
type propfindEntry struct {
	href         string
	size         int64
	sizeKnown    bool // 服务端是否返回了 getcontentlength
	modTime      time.Time
	etag         string
	contentType  string
	isCollection bool
}

// ============================================================================
// HTTP 请求辅助
// ============================================================================

// resolveURL 将存储路径 p 解析为完整的 WebDAV URL。
func (s *WebDAVStorage) resolveURL(p string) *url.URL {
	cleaned := strings.TrimPrefix(p, "/")
	if cleaned == "" {
		return s.baseURL
	}
	return s.baseURL.JoinPath(cleaned)
}

// newRequest 创建带认证的 HTTP 请求。
func (s *WebDAVStorage) newRequest(ctx context.Context, method string, urlStr string, body io.Reader) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, urlStr, body)
	if err != nil {
		return nil, err
	}
	if s.username != "" || s.password != "" {
		req.SetBasicAuth(s.username, s.password)
	}
	return req, nil
}

// hrefOnBaseURL 把远端返回的 href 映射为本驱动 baseURL 上的 URL。
//
// 安全约束:href 来自远端 WebDAV 服务的 PROPFIND 响应,属不可信输入。
// 绝对 URL(含 scheme/host)不得直接采用 —— 否则被控/被 MITM 的远端可让
// 本驱动带着 Basic 凭据访问任意内网地址(SSRF + 凭据外发)。
// 这里只取 href 的路径部分,协议与主机恒等于配置的 baseURL。
func (s *WebDAVStorage) hrefOnBaseURL(href string) *url.URL {
	parsed, err := url.Parse(href)
	if err != nil || parsed.Path == "" {
		return s.resolveURL(href)
	}
	return s.resolveURL(parsed.Path)
}

// do 发送请求并返回响应。
func (s *WebDAVStorage) do(req *http.Request) (*http.Response, error) {
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, err
	}
	return resp, nil
}

// doExpect 发送请求并检查响应状态码。
// 调用方负责关闭返回的 response body(当返回 error 时已自动关闭)。
func (s *WebDAVStorage) doExpect(req *http.Request, expected ...int) (*http.Response, error) {
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, err
	}
	for _, code := range expected {
		if resp.StatusCode == code {
			return resp, nil
		}
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
	resp.Body.Close()
	return nil, mapHTTPError(resp.StatusCode, req.URL.Path, string(body))
}

// mkcol 创建远端目录(忽略已存在错误)。
func (s *WebDAVStorage) mkcol(ctx context.Context, p string) error {
	u := s.resolveURL(p)
	req, err := s.newRequest(ctx, http.MethodPut, u.String(), nil)
	if err != nil {
		return err
	}
	req.Method = "MKCOL"
	resp, err := s.client.Do(req)
	if err != nil {
		return fmt.Errorf("webdav: mkcol %s: %w", p, err)
	}
	resp.Body.Close()
	// 201 Created 或 405 Method Not Allowed(已存在)均视为成功。
	if resp.StatusCode != http.StatusCreated &&
		resp.StatusCode != http.StatusMethodNotAllowed &&
		resp.StatusCode != http.StatusOK {
		return fmt.Errorf("webdav: mkcol %s: unexpected status %d", p, resp.StatusCode)
	}
	return nil
}

// ensureUploadDir 确保分片上传临时目录存在。
func (s *WebDAVStorage) ensureUploadDir(ctx context.Context, uploadID string) error {
	_ = s.mkcol(ctx, ".uploads")
	_ = s.mkcol(ctx, path.Join(".uploads", uploadID))
	return nil
}

// uploadPartPath 返回分片在远端的路径。
func uploadPartPath(uploadID string, part int) string {
	return path.Join(".uploads", uploadID, fmt.Sprintf("%010d", part))
}

// ============================================================================
// 读操作
// ============================================================================

// Get 读取整个对象,返回 ReadCloser 和元信息。
func (s *WebDAVStorage) Get(ctx context.Context, p string) (io.ReadCloser, *storage.ObjectInfo, error) {
	u := s.resolveURL(p)
	req, err := s.newRequest(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, nil, err
	}
	resp, err := s.doExpect(req, http.StatusOK, http.StatusPartialContent)
	if err != nil {
		return nil, nil, err
	}
	info := &storage.ObjectInfo{
		MIME: resp.Header.Get("Content-Type"),
		ETag: resp.Header.Get("ETag"),
	}
	if cl := resp.Header.Get("Content-Length"); cl != "" {
		if size, err := strconv.ParseInt(cl, 10, 64); err == nil {
			info.Size = size
		}
	}
	if lm := resp.Header.Get("Last-Modified"); lm != "" {
		if t, err := time.Parse(time.RFC1123, lm); err == nil {
			info.ModTime = t
		}
	}
	return resp.Body, info, nil
}

// RangeGet 读取对象指定字节范围(off 为偏移,length 为长度,-1 表示到末尾)。
func (s *WebDAVStorage) RangeGet(ctx context.Context, p string, off, length int64) (io.ReadCloser, error) {
	u := s.resolveURL(p)
	req, err := s.newRequest(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	var rangeVal string
	if length < 0 {
		rangeVal = fmt.Sprintf("bytes=%d-", off)
	} else {
		rangeVal = fmt.Sprintf("bytes=%d-%d", off, off+length-1)
	}
	req.Header.Set("Range", rangeVal)
	resp, err := s.doExpect(req, http.StatusPartialContent, http.StatusOK)
	if err != nil {
		return nil, err
	}
	return resp.Body, nil
}

// ============================================================================
// 写操作
// ============================================================================

// Put 上传单个对象(完整写入)。
// size 为 -1 时表示未知大小,使用 chunked 传输编码。
func (s *WebDAVStorage) Put(ctx context.Context, p string, r io.Reader, size int64, mimeType string) error {
	u := s.resolveURL(p)
	req, err := s.newRequest(ctx, http.MethodPut, u.String(), r)
	if err != nil {
		return err
	}
	if mimeType != "" {
		req.Header.Set("Content-Type", mimeType)
	}
	if size >= 0 {
		req.ContentLength = size
	}
	resp, err := s.doExpect(req, http.StatusOK, http.StatusCreated, http.StatusNoContent)
	if err != nil {
		return err
	}
	resp.Body.Close()
	return nil
}

// PutPart 上传分片(uploadID 标识一次分片上传会话,part 为分片序号)。
// 分片存储在远端 WebDAV 的 .uploads/<uploadID>/<part> 路径下。
// part 为 0-based(与业务层一致),文件名直接使用该序号。
func (s *WebDAVStorage) PutPart(ctx context.Context, uploadID, p string, part int, r io.Reader, size int64) error {
	if uploadID == "" {
		return storage.ErrInvalidPath
	}
	if part < 0 {
		return storage.ErrInvalidPath
	}

	// 迟到的分片:该上传已 complete/abort,拒绝并返回 ErrUploadNotFound,
	// 避免远端已清理的 .uploads/<uploadID>/ 目录被重新创建产生孤儿。
	if s.isFinished(uploadID) {
		return storage.ErrUploadNotFound
	}

	// 记录会话元数据(仅用于记录/清理;Complete 以远端 PROPFIND 为准,
	// 故 PutPart 不依赖内存会话也可正常写入,进程重启后无需恢复)。
	s.mu.Lock()
	session, ok := s.uploads[uploadID]
	if !ok {
		session = &webdavUploadSession{
			targetPath: strings.TrimPrefix(p, "/"),
			parts:      make(map[int]bool),
			initiated:  time.Now(),
		}
		s.uploads[uploadID] = session
	}
	s.mu.Unlock()

	// 确保临时目录存在。
	if err := s.ensureUploadDir(ctx, uploadID); err != nil {
		return err
	}

	// 分片覆盖保护:远端分片已存在且大小一致时幂等成功,不重复上传覆盖。
	partPath := uploadPartPath(uploadID, part)
	if size >= 0 {
		if entries, err := s.propfind(ctx, partPath, "0"); err == nil {
			for _, e := range entries {
				if !e.isCollection && e.sizeKnown && e.size == size {
					s.mu.Lock()
					session.parts[part] = true
					s.mu.Unlock()
					return nil
				}
			}
		}
	}

	// 上传分片。
	u := s.resolveURL(partPath)
	req, err := s.newRequest(ctx, http.MethodPut, u.String(), r)
	if err != nil {
		return err
	}
	if size >= 0 {
		req.ContentLength = size
	}
	resp, err := s.doExpect(req, http.StatusOK, http.StatusCreated, http.StatusNoContent)
	if err != nil {
		return err
	}
	resp.Body.Close()

	// 记录已上传分片。
	s.mu.Lock()
	session.parts[part] = true
	s.mu.Unlock()
	return nil
}

// CompleteMultipart 合并分片,完成上传。
// 通过管道流式拼接:逐分片 GET → 写入管道 → PUT 到目标路径。
func (s *WebDAVStorage) CompleteMultipart(ctx context.Context, uploadID, p string) error {
	if uploadID == "" {
		return storage.ErrInvalidPath
	}

	// 通过 PROPFIND 列举远端分片(比内存记录更可靠,进程重启后仍可恢复,
	// 故不依赖内存 uploads 会话是否命中)。
	uploadPrefix := path.Join(".uploads", uploadID) + "/"
	entries, err := s.propfind(ctx, uploadPrefix, "1")
	if err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			return storage.ErrUploadNotFound
		}
		return fmt.Errorf("webdav: list parts for upload %s: %w", uploadID, err)
	}

	// 收集并排序分片序号,同时汇总各分片 Content-Length 作为目标对象总长度。
	// 远端 nginx dav 等对 chunked PUT 兼容性差,已知总长度时用定长 PUT 更稳。
	type partInfo struct {
		num       int
		href      string
		size      int64
		sizeKnown bool
	}
	var parts []partInfo
	for _, e := range entries {
		// 跳过目录本身。
		if e.isCollection {
			continue
		}
		// 从 href 中提取文件名,解析分片序号。
		name := path.Base(strings.TrimSuffix(e.href, "/"))
		// URL 解码。
		name, err := url.PathUnescape(name)
		if err != nil {
			continue
		}
		num, err := strconv.Atoi(name)
		if err != nil || num < 0 {
			continue
		}
		parts = append(parts, partInfo{num: num, href: e.href, size: e.size, sizeKnown: e.sizeKnown})
	}
	if len(parts) == 0 {
		return storage.ErrPartNotFound
	}
	sort.Slice(parts, func(i, j int) bool { return parts[i].num < parts[j].num })

	// 汇总总长度:仅当所有分片都返回了 getcontentlength 时才采用定长 PUT,
	// 否则回退到 -1(chunked),保证不会因长度未知而截断。
	var totalSize int64
	allSizeKnown := true
	for _, pt := range parts {
		totalSize += pt.size
		if !pt.sizeKnown {
			allSizeKnown = false
		}
	}
	putSize := int64(-1)
	if allSizeKnown {
		putSize = totalSize
	}

	// 创建管道流式拼接分片。
	pr, pw := io.Pipe()
	go func() {
		defer pw.Close()
		for _, pt := range parts {
			// GET 分片内容。
			// href 来自远端 PROPFIND 响应,属不可信输入:只取其中的路径部分,
			// scheme/host 一律丢弃 —— 否则被控/被 MITM 的远端可让本驱动带着
			// Basic 凭据访问任意地址(SSRF + 凭据外发)。
			partURL := s.hrefOnBaseURL(pt.href)
			req, err := s.newRequest(ctx, http.MethodGet, partURL.String(), nil)
			if err != nil {
				pw.CloseWithError(err)
				return
			}
			resp, err := s.client.Do(req)
			if err != nil {
				pw.CloseWithError(err)
				return
			}
			if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
				resp.Body.Close()
				pw.CloseWithError(fmt.Errorf("webdav: get part %d: status %d", pt.num, resp.StatusCode))
				return
			}
			_, err = io.Copy(pw, resp.Body)
			resp.Body.Close()
			if err != nil {
				pw.CloseWithError(err)
				return
			}
		}
	}()

	// PUT 管道内容到目标路径:已知总长度用定长 PUT,否则 chunked。
	if err := s.Put(ctx, p, pr, putSize, ""); err != nil {
		_ = pr.Close()
		return err
	}

	// 清理临时分片目录。
	_ = s.deleteRecursive(ctx, uploadPrefix)

	// 清理会话记录,并标记上传已结束(拒绝迟到分片)。
	s.mu.Lock()
	delete(s.uploads, uploadID)
	s.mu.Unlock()
	s.markFinished(uploadID)
	return nil
}

// AbortMultipart 取消分片上传,清理临时分片。
func (s *WebDAVStorage) AbortMultipart(ctx context.Context, uploadID, p string) error {
	if uploadID == "" {
		return storage.ErrInvalidPath
	}
	uploadPrefix := path.Join(".uploads", uploadID) + "/"
	if err := s.deleteRecursive(ctx, uploadPrefix); err != nil {
		return fmt.Errorf("webdav: abort multipart %s: %w", uploadID, err)
	}
	s.mu.Lock()
	delete(s.uploads, uploadID)
	s.mu.Unlock()
	s.markFinished(uploadID)
	return nil
}

// deleteRecursive 递归删除远端路径(先删除子资源,再删除自身)。
func (s *WebDAVStorage) deleteRecursive(ctx context.Context, p string) error {
	// 先列举子资源。
	entries, err := s.propfind(ctx, p, "1")
	if err != nil {
		// 如果路径不存在,视为成功。
		if errors.Is(err, storage.ErrNotFound) {
			return nil
		}
		return err
	}
	// 删除所有子资源。
	for _, e := range entries {
		if e.href == "" {
			continue
		}
		// href 属远端可控输入:只取路径部分,禁止跨 host 请求
		// (否则远端可诱导本驱动带着 Basic 凭据向内网发起 DELETE)。
		u := s.hrefOnBaseURL(e.href)
		req, err := s.newRequest(ctx, http.MethodDelete, u.String(), nil)
		if err != nil {
			continue
		}
		resp, err := s.client.Do(req)
		if err != nil {
			continue
		}
		resp.Body.Close()
	}
	// 删除自身。
	u := s.resolveURL(strings.TrimSuffix(p, "/"))
	req, err := s.newRequest(ctx, http.MethodDelete, u.String(), nil)
	if err != nil {
		return err
	}
	resp, err := s.doExpect(req, http.StatusOK, http.StatusNoContent, http.StatusNotFound)
	if err != nil {
		return err
	}
	resp.Body.Close()
	return nil
}

// ============================================================================
// 管理操作
// ============================================================================

// Delete 删除对象。
func (s *WebDAVStorage) Delete(ctx context.Context, p string) error {
	u := s.resolveURL(p)
	req, err := s.newRequest(ctx, http.MethodDelete, u.String(), nil)
	if err != nil {
		return err
	}
	resp, err := s.doExpect(req, http.StatusOK, http.StatusNoContent, http.StatusNotFound)
	if err != nil {
		return err
	}
	resp.Body.Close()
	return nil
}

// Stat 获取对象元信息(不读内容)。
func (s *WebDAVStorage) Stat(ctx context.Context, p string) (*storage.ObjectInfo, error) {
	entries, err := s.propfind(ctx, p, "0")
	if err != nil {
		return nil, err
	}
	if len(entries) == 0 {
		return nil, storage.ErrNotFound
	}
	e := entries[0]
	if e.isCollection {
		return nil, storage.ErrInvalidPath
	}
	return &storage.ObjectInfo{
		Size:    e.size,
		ModTime: e.modTime,
		ETag:    e.etag,
		MIME:    e.contentType,
	}, nil
}

// List 列举指定前缀下的对象,返回 ObjectEntry 通道。
// recursive=true 时递归列举(Depth: infinity)。
func (s *WebDAVStorage) List(ctx context.Context, prefix string, recursive bool) (<-chan storage.ObjectEntry, error) {
	listPrefix := strings.TrimPrefix(prefix, "/")
	if listPrefix != "" && !strings.HasSuffix(listPrefix, "/") {
		listPrefix += "/"
	}

	depth := "1"
	if recursive {
		depth = "infinity"
	}

	entries, err := s.propfind(ctx, listPrefix, depth)
	if err != nil {
		return nil, err
	}

	ch := make(chan storage.ObjectEntry, 64)
	go func() {
		defer close(ch)
		for _, e := range entries {
			// 跳过前缀目录自身。
			href, err := url.PathUnescape(e.href)
			if err != nil {
				ch <- storage.ObjectEntry{Err: fmt.Errorf("webdav: decode href: %w", err)}
				continue
			}
			// 规范化:去掉前导 /,确保与 listPrefix 可比较。
			hrefPath := strings.TrimPrefix(href, "/")
			if hrefPath == strings.TrimSuffix(listPrefix, "/") {
				continue
			}
			entry := storage.ObjectEntry{
				Path:    hrefPath,
				Size:    e.size,
				ModTime: e.modTime,
				IsDir:   e.isCollection,
				ETag:    e.etag,
			}
			select {
			case ch <- entry:
			case <-ctx.Done():
				return
			}
		}
	}()
	return ch, nil
}

// Copy 同存储内复制对象(WebDAV COPY 方法)。
func (s *WebDAVStorage) Copy(ctx context.Context, src, dst string) error {
	srcURL := s.resolveURL(src)
	dstURL := s.resolveURL(dst)
	req, err := s.newRequest(ctx, "COPY", srcURL.String(), nil)
	if err != nil {
		return err
	}
	req.Header.Set("Destination", dstURL.String())
	resp, err := s.doExpect(req, http.StatusOK, http.StatusCreated, http.StatusNoContent)
	if err != nil {
		return err
	}
	resp.Body.Close()
	return nil
}

// Move 同存储内重命名/移动对象(WebDAV MOVE 方法)。
func (s *WebDAVStorage) Move(ctx context.Context, src, dst string) error {
	srcURL := s.resolveURL(src)
	dstURL := s.resolveURL(dst)
	req, err := s.newRequest(ctx, "MOVE", srcURL.String(), nil)
	if err != nil {
		return err
	}
	req.Header.Set("Destination", dstURL.String())
	resp, err := s.doExpect(req, http.StatusOK, http.StatusCreated, http.StatusNoContent)
	if err != nil {
		return err
	}
	resp.Body.Close()
	return nil
}

// ============================================================================
// PROPFIND 实现
// ============================================================================

// propfind 发送 PROPFIND 请求并解析响应。
// depth 为 "0"(仅自身)、"1"(单层)或 "infinity"(递归)。
func (s *WebDAVStorage) propfind(ctx context.Context, p string, depth string) ([]propfindEntry, error) {
	u := s.resolveURL(p)
	req, err := s.newRequest(ctx, "PROPFIND", u.String(), bytes.NewReader([]byte(propfindBody)))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Depth", depth)
	req.Header.Set("Content-Type", "application/xml; charset=utf-8")

	resp, err := s.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("webdav: propfind %s: %w", p, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return nil, storage.ErrNotFound
	}
	if resp.StatusCode != http.StatusMultiStatus {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return nil, mapHTTPError(resp.StatusCode, p, string(body))
	}

	var ms multistatus
	if err := xml.NewDecoder(resp.Body).Decode(&ms); err != nil {
		return nil, fmt.Errorf("webdav: parse propfind response: %w", err)
	}

	entries := make([]propfindEntry, 0, len(ms.Responses))
	for _, r := range ms.Responses {
		entry := propfindEntry{
			href: r.Href,
		}
		// 取第一个成功的 propstat。
		for _, ps := range r.Propstat {
			if ps.Prop.ContentLength != nil {
				entry.size = *ps.Prop.ContentLength
				entry.sizeKnown = true
			}
			if ps.Prop.LastModified != nil {
				if t, err := time.Parse(time.RFC1123, *ps.Prop.LastModified); err == nil {
					entry.modTime = t
				}
			}
			if ps.Prop.ETag != nil {
				entry.etag = *ps.Prop.ETag
			}
			if ps.Prop.ContentType != nil {
				entry.contentType = *ps.Prop.ContentType
			}
			if ps.Prop.ResourceType != nil && ps.Prop.ResourceType.Collection != nil {
				entry.isCollection = true
			}
		}
		entries = append(entries, entry)
	}
	return entries, nil
}

// ============================================================================
// 辅助函数
// ============================================================================

// mapHTTPError 将 HTTP 状态码映射为存储层通用错误。
func mapHTTPError(statusCode int, path string, body string) error {
	switch statusCode {
	case http.StatusNotFound:
		return storage.ErrNotFound
	case http.StatusForbidden:
		return storage.ErrPermissionDenied
	case http.StatusConflict:
		return fmt.Errorf("webdav: conflict on %s: %s", path, body)
	case http.StatusMethodNotAllowed:
		return fmt.Errorf("webdav: method not allowed on %s: %s", path, body)
	case http.StatusInsufficientStorage:
		return fmt.Errorf("webdav: insufficient storage for %s: %s", path, body)
	default:
		return fmt.Errorf("webdav: unexpected status %d on %s: %s", statusCode, path, body)
	}
}
