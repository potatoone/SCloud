// Package s3 提供基于 AWS SDK for Go v2 的 S3 兼容存储驱动实现。
// 支持 MinIO / 腾讯云 COS / 阿里云 OSS 等 S3 兼容服务。
// 分片上传使用 S3 原生 Multipart Upload API。
package s3

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/feature/s3/manager"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	s3types "github.com/aws/aws-sdk-go-v2/service/s3/types"

	"scloud/internal/storage"
)

// ============================================================================
// S3Config — S3 驱动配置
// ============================================================================

// S3Config S3 兼容存储的驱动配置。
// 凭证字段(AccessKey/SecretKey)在存入 DB 时已加密,
// Manager 解密后注入此结构。
type S3Config struct {
	Endpoint     string `json:"endpoint"`     // S3 端点,如 https://s3.amazonaws.com
	Bucket       string `json:"bucket"`       // 桶名
	AccessKey    string `json:"accessKey"`    // 访问密钥
	SecretKey    string `json:"secretKey"`    // 秘密密钥
	Region       string `json:"region"`       // 区域,如 us-east-1
	UsePathStyle bool   `json:"usePathStyle"` // 是否使用 path-style(MinIO 需设为 true)
}

// ============================================================================
// S3Storage — S3 兼容 Storage 实现
// ============================================================================

// S3Storage 基于 AWS SDK v2 的 S3 兼容存储驱动。
type S3Storage struct {
	client   *s3.Client
	uploader *manager.Uploader
	bucket   string
	// mu 保护 multipartSessions 与 finished 的并发访问。
	mu sync.Mutex
	// multipartSessions 记录活跃的分片上传会话。
	// key 为外部 uploadID,value 为 S3 原生 multipart 上传信息。
	multipartSessions map[string]*multipartSession
	// finished 记录已 complete/abort 的 uploadID,用于拒绝迟到的 PutPart。
	// 进程内记录;进程重启后由服务端状态(recoverSession)与服务层会话缺失兜底。
	finished map[string]time.Time
}

// finishedUploadTTL 完成标记的保留时长,超时后清理,避免 finished 无界增长。
const finishedUploadTTL = time.Hour

// multipartSession 记录一次 S3 分片上传的会话状态。
type multipartSession struct {
	s3UploadID string         // S3 返回的 UploadID
	parts      map[int]string // part number(0-based) -> ETag
	sizes      map[int]int64  // part number(0-based) -> 分片大小(仅 size>=0 时记录)
	path       string         // 目标对象 key
	initiated  time.Time      // 创建时间
	mu         sync.Mutex     // 保护 s3UploadID/parts/sizes 的并发写入
}

// init 注册 s3 驱动工厂到 storage 包的全局注册表。
// 调用方需通过 blank import "scloud/internal/storage/s3" 触发注册。
func init() {
	storage.RegisterDriver(storage.DriverS3, func(ctx context.Context, cfg map[string]any) (storage.Storage, error) {
		s3cfg := S3Config{
			Endpoint:     storage.GetString(cfg, "endpoint"),
			Bucket:       storage.GetString(cfg, "bucket"),
			AccessKey:    storage.GetString(cfg, "accessKey"),
			SecretKey:    storage.GetString(cfg, "secretKey"),
			Region:       storage.GetString(cfg, "region"),
			UsePathStyle: storage.GetBool(cfg, "usePathStyle"),
		}
		return New(ctx, s3cfg)
	})
}

// New 创建一个 S3 兼容存储实例。
func New(ctx context.Context, cfg S3Config) (*S3Storage, error) {
	if cfg.Bucket == "" {
		return nil, fmt.Errorf("s3: bucket is required")
	}
	// 出站地址校验:允许私网自托管(MinIO/NAS),但拒绝云元数据地址 ——
	// endpoint 由管理员配置,一旦被诱导填成 169.254.169.254 等地址,
	// SigV4 请求会把请求与凭证发往元数据服务(SSRF + 凭据外发)。
	if cfg.Endpoint != "" {
		if err := storage.CheckEndpointURL(cfg.Endpoint); err != nil {
			return nil, err
		}
	}

	awsCfg, err := awsconfig.LoadDefaultConfig(ctx,
		awsconfig.WithRegion(cfg.Region),
		awsconfig.WithCredentialsProvider(
			credentials.NewStaticCredentialsProvider(cfg.AccessKey, cfg.SecretKey, ""),
		),
	)
	if err != nil {
		return nil, fmt.Errorf("s3: load aws config: %w", err)
	}

	client := s3.NewFromConfig(awsCfg, func(o *s3.Options) {
		if cfg.Endpoint != "" {
			o.BaseEndpoint = &cfg.Endpoint
		}
		o.UsePathStyle = cfg.UsePathStyle
	})

	uploader := manager.NewUploader(client)

	return &S3Storage{
		client:            client,
		uploader:          uploader,
		bucket:            cfg.Bucket,
		multipartSessions: make(map[string]*multipartSession),
		finished:          make(map[string]time.Time),
	}, nil
}

// ============================================================================
// 路径处理
// ============================================================================

// cleanKey 清理对象 key,去除前导 /。
func cleanKey(p string) string {
	if p == "" || p == "/" {
		return ""
	}
	return strings.TrimPrefix(strings.TrimPrefix(p, "/"), "./")
}

// ============================================================================
// 读操作
// ============================================================================

// Get 读取整个对象,返回 ReadCloser 和元信息。
func (s *S3Storage) Get(ctx context.Context, p string) (io.ReadCloser, *storage.ObjectInfo, error) {
	key := cleanKey(p)
	if key == "" {
		return nil, nil, storage.ErrInvalidPath
	}
	out, err := s.client.GetObject(ctx, &s3.GetObjectInput{
		Bucket: &s.bucket,
		Key:    &key,
	})
	if err != nil {
		return nil, nil, mapS3Error(err, p)
	}
	info := &storage.ObjectInfo{
		Size:    derefInt64(out.ContentLength),
		ModTime: derefTime(out.LastModified),
		ETag:    derefStr(out.ETag),
	}
	if out.ContentType != nil {
		info.MIME = *out.ContentType
	}
	return out.Body, info, nil
}

// RangeGet 读取对象指定字节范围(off 为偏移,length 为长度,-1 表示到末尾)。
func (s *S3Storage) RangeGet(ctx context.Context, p string, off, length int64) (io.ReadCloser, error) {
	key := cleanKey(p)
	if key == "" {
		return nil, storage.ErrInvalidPath
	}
	var rangeStr string
	if length < 0 {
		rangeStr = fmt.Sprintf("bytes=%d-", off)
	} else {
		rangeStr = fmt.Sprintf("bytes=%d-%d", off, off+length-1)
	}
	out, err := s.client.GetObject(ctx, &s3.GetObjectInput{
		Bucket: &s.bucket,
		Key:    &key,
		Range:  &rangeStr,
	})
	if err != nil {
		return nil, mapS3Error(err, p)
	}
	return out.Body, nil
}

// ============================================================================
// 写操作
// ============================================================================

// Put 上传单个对象(完整写入)。
// size 为 -1 时表示未知大小,使用 manager.Uploader 自动分片上传。
func (s *S3Storage) Put(ctx context.Context, p string, r io.Reader, size int64, mimeType string) error {
	key := cleanKey(p)
	if key == "" {
		return storage.ErrInvalidPath
	}
	contentType := mimeType
	if contentType == "" {
		contentType = "application/octet-stream"
	}

	// 使用 Uploader 自动处理大文件分片和未知大小的情况。
	_, err := s.uploader.Upload(ctx, &s3.PutObjectInput{
		Bucket:      &s.bucket,
		Key:         &key,
		Body:        r,
		ContentType: &contentType,
	})
	if err != nil {
		return fmt.Errorf("s3: put %s: %w", p, err)
	}
	return nil
}

// PutPart 上传分片(uploadID 标识一次分片上传会话,part 为分片序号)。
// 首次调用时自动初始化 S3 Multipart Upload。
// part 为 0-based;S3 API 的 PartNumber 为 1-based,此处内部 +1 转换。
func (s *S3Storage) PutPart(ctx context.Context, uploadID, p string, part int, r io.Reader, size int64) error {
	if uploadID == "" {
		return storage.ErrInvalidPath
	}
	if part < 0 {
		return storage.ErrInvalidPath
	}
	key := cleanKey(p)
	if key == "" {
		return storage.ErrInvalidPath
	}

	// 迟到的分片:该上传已 complete/abort,拒绝并返回 ErrUploadNotFound,
	// 避免在服务端创建无法合并的孤儿 multipart upload。
	if s.isFinished(uploadID) {
		return storage.ErrUploadNotFound
	}

	session := s.getSession(uploadID)
	if session == nil {
		// 内存会话缺失(通常为进程重启):尝试从 S3 服务端恢复已有上传。
		// 否则已上传分片将成为永远无法合并的孤儿,断点续传失效。
		recovered, err := s.recoverSession(ctx, uploadID, key)
		if err != nil {
			return err
		}
		if recovered != nil {
			session = recovered
		} else {
			// 服务端无进行中的上传:视为全新上传,建立空会话。
			// 注意:不能用"目标对象已存在"判定为迟到分片——孤儿 blob 的合法
			// 重传同样会命中已存在的 key,那样会误拒正常上传。Complete/abort
			// 后的迟到分片由 finished 标记在进程内拦截。
			session = s.newSession(uploadID, key)
		}
	}
	if session.path != key {
		return storage.ErrUploadNotFound
	}

	session.mu.Lock()
	// 分片覆盖保护:该分片已上传且大小一致时幂等成功,不重复上传覆盖。
	if _, ok := session.parts[part]; ok {
		if known, hasSize := session.sizes[part]; hasSize && size >= 0 && known == size {
			session.mu.Unlock()
			return nil
		}
	}
	// 初始化 S3 Multipart Upload。
	if session.s3UploadID == "" {
		contentType := "application/octet-stream"
		initOut, err := s.client.CreateMultipartUpload(ctx, &s3.CreateMultipartUploadInput{
			Bucket:      &s.bucket,
			Key:         &key,
			ContentType: &contentType,
		})
		if err != nil {
			session.mu.Unlock()
			return fmt.Errorf("s3: create multipart upload: %w", err)
		}
		session.s3UploadID = derefStr(initOut.UploadId)
	}
	s3UploadID := session.s3UploadID
	session.mu.Unlock()

	// 上传分片(S3 PartNumber 为 1-based,业务层 part 为 0-based,此处 +1)。
	out, err := s.client.UploadPart(ctx, &s3.UploadPartInput{
		Bucket:     &s.bucket,
		Key:        &key,
		UploadId:   &s3UploadID,
		PartNumber: aws.Int32(int32(part + 1)),
		Body:       r,
	})
	if err != nil {
		return fmt.Errorf("s3: upload part %d: %w", part, err)
	}

	session.mu.Lock()
	session.parts[part] = derefStr(out.ETag)
	if size >= 0 {
		session.sizes[part] = size
	} else {
		delete(session.sizes, part)
	}
	session.mu.Unlock()
	return nil
}

// getSession 返回本地缓存的会话,不存在返回 nil。
func (s *S3Storage) getSession(uploadID string) *multipartSession {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.multipartSessions[uploadID]
}

// newSession 创建并缓存一个空会话(不发起任何 S3 请求)。
func (s *S3Storage) newSession(uploadID, key string) *multipartSession {
	s.mu.Lock()
	defer s.mu.Unlock()
	if existing, ok := s.multipartSessions[uploadID]; ok {
		return existing
	}
	session := &multipartSession{
		parts:     make(map[int]string),
		sizes:     make(map[int]int64),
		path:      key,
		initiated: time.Now(),
	}
	s.multipartSessions[uploadID] = session
	return session
}

// recoverSession 在本地内存会话缺失时,尝试从 S3 服务端恢复分片上传会话。
//
// 背景:multipartSessions 是进程内内存映射,进程重启(或实例切换)后丢失。
// 若此时直接按空会话重新 CreateMultipartUpload,已上传的分片会变成永远无法
// 合并的孤儿,且 CompleteMultipart 会因本地无会话返回 ErrUploadNotFound,
// 断点续传彻底失效。
//
// 恢复流程:
//  1. ListMultipartUploads(Prefix=目标对象 key)找到该对象仍在进行的 multipart
//     upload。S3 返回的 Uploads[].Key 即对象 key,因此无需额外的
//     uploadId→key 映射,直接用调用方传入的 key 精确匹配即可;
//  2. ListParts 拉取已上传分片,重建 partNumber(0-based)→ETag/大小 映射,
//     供 CompleteMultipart 组装 CompletedPart。
//
// 返回 (nil, nil) 表示服务端确实没有进行中的上传(全新会话或已完成)。
func (s *S3Storage) recoverSession(ctx context.Context, uploadID, key string) (*multipartSession, error) {
	out, err := s.client.ListMultipartUploads(ctx, &s3.ListMultipartUploadsInput{
		Bucket: &s.bucket,
		Prefix: &key,
	})
	if err != nil {
		return nil, fmt.Errorf("s3: list multipart uploads for %s: %w", key, err)
	}

	// Prefix 只保证前缀匹配,必须精确比较 Key,避免命中同前缀的其他对象。
	var chosen *s3types.MultipartUpload
	var chosenInit time.Time
	for i := range out.Uploads {
		u := &out.Uploads[i]
		if derefStr(u.Key) != key {
			continue
		}
		init := derefTime(u.Initiated)
		// 同一 key 若存在多个进行中的上传(极端并发),取最早创建的一个,
		// 保证多次恢复结果稳定(不随 ListParts/List 顺序漂移)。
		if chosen == nil || init.Before(chosenInit) {
			chosen = u
			chosenInit = init
		}
	}
	if chosen == nil {
		return nil, nil
	}

	session := &multipartSession{
		s3UploadID: derefStr(chosen.UploadId),
		parts:      make(map[int]string),
		sizes:      make(map[int]int64),
		path:       key,
		initiated:  chosenInit,
	}
	if session.s3UploadID == "" {
		return nil, nil
	}

	// 用 ListParts 重建已上传分片映射(含 ETag 与大小)。
	var marker *string
	for {
		lp, err := s.client.ListParts(ctx, &s3.ListPartsInput{
			Bucket:           &s.bucket,
			Key:              &key,
			UploadId:         &session.s3UploadID,
			PartNumberMarker: marker,
		})
		if err != nil {
			return nil, fmt.Errorf("s3: list parts for %s: %w", key, err)
		}
		for _, pt := range lp.Parts {
			n := int(aws.ToInt32(pt.PartNumber)) // S3 PartNumber 为 1-based
			if n <= 0 {
				continue
			}
			session.parts[n-1] = derefStr(pt.ETag) // 内部 key 为 0-based
			session.sizes[n-1] = derefInt64(pt.Size)
		}
		if !aws.ToBool(lp.IsTruncated) || lp.NextPartNumberMarker == nil {
			break
		}
		marker = lp.NextPartNumberMarker
	}

	s.mu.Lock()
	s.multipartSessions[uploadID] = session
	s.mu.Unlock()
	return session, nil
}

// markFinished 记录 uploadID 已结束(complete/abort)。
func (s *S3Storage) markFinished(uploadID string) {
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
func (s *S3Storage) isFinished(uploadID string) bool {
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

// CompleteMultipart 合并分片,完成上传。
func (s *S3Storage) CompleteMultipart(ctx context.Context, uploadID, p string) error {
	key := cleanKey(p)
	if key == "" {
		return storage.ErrInvalidPath
	}

	session := s.getSession(uploadID)
	if session == nil {
		// 内存会话缺失(进程重启):从服务端恢复,否则已上传分片无法合并。
		recovered, err := s.recoverSession(ctx, uploadID, key)
		if err != nil {
			return err
		}
		if recovered == nil {
			return storage.ErrUploadNotFound
		}
		session = recovered
	}
	if session.path != key {
		return storage.ErrUploadNotFound
	}

	session.mu.Lock()
	if session.s3UploadID == "" {
		session.mu.Unlock()
		return storage.ErrPartNotFound
	}
	if len(session.parts) == 0 {
		session.mu.Unlock()
		return storage.ErrPartNotFound
	}

	// 收集并排序分片。
	partNums := make([]int, 0, len(session.parts))
	for pn := range session.parts {
		partNums = append(partNums, pn)
	}
	sort.Ints(partNums)

	completedParts := make([]s3types.CompletedPart, 0, len(partNums))
	for _, pn := range partNums {
		etag := session.parts[pn]
		completedParts = append(completedParts, s3types.CompletedPart{
			ETag:       &etag,
			PartNumber: aws.Int32(int32(pn + 1)), // 内部 key 为 0-based,S3 API 1-based
		})
	}
	s3UploadID := session.s3UploadID
	session.mu.Unlock()

	_, err := s.client.CompleteMultipartUpload(ctx, &s3.CompleteMultipartUploadInput{
		Bucket:   &s.bucket,
		Key:      &key,
		UploadId: &s3UploadID,
		MultipartUpload: &s3types.CompletedMultipartUpload{
			Parts: completedParts,
		},
	})
	if err != nil {
		return fmt.Errorf("s3: complete multipart upload: %w", err)
	}

	s.mu.Lock()
	delete(s.multipartSessions, uploadID)
	s.mu.Unlock()
	s.markFinished(uploadID)
	return nil
}

// AbortMultipart 取消分片上传,清理临时分片。
func (s *S3Storage) AbortMultipart(ctx context.Context, uploadID, p string) error {
	key := cleanKey(p)
	if key == "" {
		return storage.ErrInvalidPath
	}

	s.mu.Lock()
	session, ok := s.multipartSessions[uploadID]
	delete(s.multipartSessions, uploadID)
	s.mu.Unlock()

	if !ok {
		// 本地无会话(进程重启):尝试从服务端找到该对象进行中的上传并取消。
		recovered, err := s.recoverSession(ctx, uploadID, key)
		if err != nil {
			return err
		}
		if recovered == nil {
			// 服务端也没有进行中的上传:视为已取消/不存在,拒绝后续迟到分片。
			s.markFinished(uploadID)
			return storage.ErrUploadNotFound
		}
		session = recovered
		s.mu.Lock()
		delete(s.multipartSessions, uploadID)
		s.mu.Unlock()
	}

	if session.s3UploadID != "" {
		_, err := s.client.AbortMultipartUpload(ctx, &s3.AbortMultipartUploadInput{
			Bucket:   &s.bucket,
			Key:      &key,
			UploadId: &session.s3UploadID,
		})
		if err != nil {
			return fmt.Errorf("s3: abort multipart upload: %w", err)
		}
	}
	s.markFinished(uploadID)
	return nil
}

// ============================================================================
// 管理操作
// ============================================================================

// Delete 删除对象。
func (s *S3Storage) Delete(ctx context.Context, p string) error {
	key := cleanKey(p)
	if key == "" {
		return storage.ErrInvalidPath
	}
	_, err := s.client.DeleteObject(ctx, &s3.DeleteObjectInput{
		Bucket: &s.bucket,
		Key:    &key,
	})
	if err != nil {
		return mapS3Error(err, p)
	}
	return nil
}

// Stat 获取对象元信息(不读内容)。
func (s *S3Storage) Stat(ctx context.Context, p string) (*storage.ObjectInfo, error) {
	key := cleanKey(p)
	if key == "" {
		return nil, storage.ErrInvalidPath
	}
	out, err := s.client.HeadObject(ctx, &s3.HeadObjectInput{
		Bucket: &s.bucket,
		Key:    &key,
	})
	if err != nil {
		return nil, mapS3Error(err, p)
	}
	info := &storage.ObjectInfo{
		Size:    derefInt64(out.ContentLength),
		ModTime: derefTime(out.LastModified),
		ETag:    derefStr(out.ETag),
	}
	if out.ContentType != nil {
		info.MIME = *out.ContentType
	}
	return info, nil
}

// List 列举指定前缀下的对象,返回 ObjectEntry 通道。
// recursive=true 时递归列举(不使用 delimiter)。
func (s *S3Storage) List(ctx context.Context, prefix string, recursive bool) (<-chan storage.ObjectEntry, error) {
	keyPrefix := cleanKey(prefix)
	if keyPrefix != "" && !strings.HasSuffix(keyPrefix, "/") {
		keyPrefix += "/"
	}

	ch := make(chan storage.ObjectEntry, 64)
	go func() {
		defer close(ch)
		var continuationToken *string
		delimiter := "/"
		if recursive {
			delimiter = ""
		}
		for {
			out, err := s.client.ListObjectsV2(ctx, &s3.ListObjectsV2Input{
				Bucket:            &s.bucket,
				Prefix:            &keyPrefix,
				Delimiter:         &delimiter,
				ContinuationToken: continuationToken,
			})
			if err != nil {
				ch <- storage.ObjectEntry{Err: fmt.Errorf("s3: list %s: %w", prefix, err)}
				return
			}

			// 公共前缀(目录)。
			for _, cp := range out.CommonPrefixes {
				dirPath := derefStr(cp.Prefix)
				entry := storage.ObjectEntry{
					Path:  dirPath,
					IsDir: true,
				}
				select {
				case ch <- entry:
				case <-ctx.Done():
					return
				}
			}

			// 对象。
			for _, obj := range out.Contents {
				entry := storage.ObjectEntry{
					Path:    derefStr(obj.Key),
					Size:    derefInt64(obj.Size),
					ModTime: derefTime(obj.LastModified),
					IsDir:   false,
					ETag:    derefStr(obj.ETag),
				}
				select {
				case ch <- entry:
				case <-ctx.Done():
					return
				}
			}

			if !aws.ToBool(out.IsTruncated) {
				return
			}
			continuationToken = out.NextContinuationToken
		}
	}()
	return ch, nil
}

// s3MaxSingleCopySize 单次 CopyObject 的大小上限。
// S3 协议规定 CopyObject 最大支持 5 GB,超过必须走分段复制。
const s3MaxSingleCopySize = int64(5 * 1024 * 1024 * 1024)

// s3CopyPartSize 分段复制每段大小(1 GB,须 >= 5 MB 且 <= 5 GB)。
const s3CopyPartSize = int64(1024 * 1024 * 1024)

// Copy 同存储内复制对象。
// 对象 > 5 GB 时,单次 CopyObject 超出 S3 上限,改用 UploadPartCopy 分段复制。
func (s *S3Storage) Copy(ctx context.Context, src, dst string) error {
	srcKey := cleanKey(src)
	dstKey := cleanKey(dst)
	if srcKey == "" || dstKey == "" {
		return storage.ErrInvalidPath
	}

	// 先取源对象大小,据此选择单次复制或分段复制。
	head, err := s.client.HeadObject(ctx, &s3.HeadObjectInput{
		Bucket: &s.bucket,
		Key:    &srcKey,
	})
	if err != nil {
		return mapS3Error(err, src)
	}
	size := derefInt64(head.ContentLength)
	source := fmt.Sprintf("%s/%s", s.bucket, srcKey)

	if size <= s3MaxSingleCopySize {
		_, err := s.client.CopyObject(ctx, &s3.CopyObjectInput{
			Bucket:     &s.bucket,
			Key:        &dstKey,
			CopySource: &source,
		})
		if err != nil {
			return mapS3Error(err, src)
		}
		return nil
	}

	return s.copyMultipart(ctx, src, dstKey, source, size)
}

// copyMultipart 通过 UploadPartCopy 分段复制大对象(> 5 GB)。
func (s *S3Storage) copyMultipart(ctx context.Context, src, dstKey, source string, size int64) error {
	initOut, err := s.client.CreateMultipartUpload(ctx, &s3.CreateMultipartUploadInput{
		Bucket: &s.bucket,
		Key:    &dstKey,
	})
	if err != nil {
		return fmt.Errorf("s3: create multipart copy %s: %w", src, err)
	}
	uploadID := derefStr(initOut.UploadId)

	completed := make([]s3types.CompletedPart, 0, size/s3CopyPartSize+1)
	var offset int64
	partNum := int32(1)
	for offset < size {
		end := offset + s3CopyPartSize - 1
		if end >= size {
			end = size - 1
		}
		rangeStr := fmt.Sprintf("bytes=%d-%d", offset, end)

		out, err := s.client.UploadPartCopy(ctx, &s3.UploadPartCopyInput{
			Bucket:          &s.bucket,
			Key:             &dstKey,
			UploadId:        &uploadID,
			PartNumber:      aws.Int32(partNum),
			CopySource:      &source,
			CopySourceRange: &rangeStr,
		})
		if err != nil {
			_, _ = s.client.AbortMultipartUpload(ctx, &s3.AbortMultipartUploadInput{
				Bucket:   &s.bucket,
				Key:      &dstKey,
				UploadId: &uploadID,
			})
			return fmt.Errorf("s3: upload part copy %s: %w", src, err)
		}

		var etag string
		if out.CopyPartResult != nil {
			etag = derefStr(out.CopyPartResult.ETag)
		}
		completed = append(completed, s3types.CompletedPart{
			ETag:       &etag,
			PartNumber: aws.Int32(partNum),
		})

		offset = end + 1
		partNum++
	}

	if _, err := s.client.CompleteMultipartUpload(ctx, &s3.CompleteMultipartUploadInput{
		Bucket:   &s.bucket,
		Key:      &dstKey,
		UploadId: &uploadID,
		MultipartUpload: &s3types.CompletedMultipartUpload{
			Parts: completed,
		},
	}); err != nil {
		return fmt.Errorf("s3: complete multipart copy %s: %w", src, err)
	}
	return nil
}

// Move 同存储内重命名/移动对象。
// S3 无原生 rename,Copy + Delete 实现。
func (s *S3Storage) Move(ctx context.Context, src, dst string) error {
	if err := s.Copy(ctx, src, dst); err != nil {
		return err
	}
	return s.Delete(ctx, src)
}

// ============================================================================
// 辅助函数
// ============================================================================

// mapS3Error 将 S3 错误映射为存储层通用错误。
func mapS3Error(err error, path string) error {
	if err == nil {
		return nil
	}
	var nf *s3types.NotFound
	var nsk *s3types.NoSuchKey
	if errors.As(err, &nf) || errors.As(err, &nsk) {
		return storage.ErrNotFound
	}
	// HTTP 404 检查。
	var httpErr interface{ HTTPStatusCode() int }
	if errors.As(err, &httpErr) && httpErr.HTTPStatusCode() == http.StatusNotFound {
		return storage.ErrNotFound
	}
	return fmt.Errorf("s3: operation on %s: %w", path, err)
}

// derefStr 安全解引用 *string。
func derefStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

// derefInt64 安全解引用 *int64。
func derefInt64(p *int64) int64 {
	if p == nil {
		return 0
	}
	return *p
}

// derefTime 安全解引用 *time.Time。
func derefTime(p *time.Time) time.Time {
	if p == nil {
		return time.Time{}
	}
	return *p
}
