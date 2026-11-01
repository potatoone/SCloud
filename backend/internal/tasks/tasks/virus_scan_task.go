package tasks

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"time"

	"github.com/hibiken/asynq"
	"go.uber.org/zap"

	"scloud/internal/pkg/logger"
	"scloud/internal/storage"
)

// =============================================================================
// 常量与负载
// =============================================================================

// VirusScanTaskType 病毒扫描任务的 asynq 任务类型。
const VirusScanTaskType = "virus:scan"

// VirusScanPayload 病毒扫描任务的 JSON 负载。
//
// 上传完成时由 service 层投递,调用 ClamAV 扫描文件内容。
type VirusScanPayload struct {
	NodeID      int64  `json:"node_id"`      // 文件节点 ID
	StorageID   string `json:"storage_id"`   // 存储后端 ID
	StoragePath string `json:"storage_path"` // 文件在存储中的路径
}

// =============================================================================
// Handler
// =============================================================================

// VirusScanHandler 病毒扫描任务处理器。
//
// 处理流程:
//  1. 从存储读取文件内容。
//  2. 通过 ClamAV INstream 协议(TCP)流式扫描。
//  3. 命中病毒:将文件移至 `.quarantine/` 隔离区 + 删除原文件 + 通知用户。
//  4. 未命中:记录日志,不修改文件。
//
// ClamAV 地址通过构造函数传入(如 "127.0.0.1:3310")。
// 若 ClamAV 不可达,任务失败并重试。
type VirusScanHandler struct {
	storageMgr storage.Manager
	clamAddr   string                   // ClamAV 地址,如 "127.0.0.1:3310"
	notify     VirusScanNotifier        // 病毒命中通知回调(可选)
	quarantine VirusScanNodeQuarantiner // 隔离后节点状态更新回调(可选)
	blobRefs   VirusScanBlobRefCounter  // 隔离删源前的 blob 引用计数(可选)
}

// NewVirusScanHandler 创建病毒扫描任务处理器。
//
// 参数:
//   - storageMgr: 存储管理器
//   - clamAddr:   ClamAV 服务地址(host:port),留空则禁用扫描
//   - opts:       可选配置(如注入通知器)
func NewVirusScanHandler(storageMgr storage.Manager, clamAddr string, opts ...VirusScanOption) *VirusScanHandler {
	h := &VirusScanHandler{
		storageMgr: storageMgr,
		clamAddr:   clamAddr,
	}
	for _, opt := range opts {
		opt(h)
	}
	return h
}

// VirusScanNotifier 病毒命中通知接口。
// 由外部注入实现(如邮件/站内信),避免直接依赖通知服务。
type VirusScanNotifier interface {
	// NotifyVirusDetected 通知用户文件被检测到病毒并已隔离。
	NotifyVirusDetected(ctx context.Context, nodeID int64, virusName string) error
}

// VirusScanOption 可选配置函数。
type VirusScanOption func(*VirusScanHandler)

// WithVirusScanNotifier 注入病毒命中通知回调。
func WithVirusScanNotifier(notifier VirusScanNotifier) VirusScanOption {
	return func(h *VirusScanHandler) {
		h.notify = notifier
	}
}

// VirusScanNodeQuarantiner 病毒隔离后的节点状态更新端口。
//
// 背景:命中病毒后仅把存储对象搬入隔离区并删除原对象,却不更新 sc_nodes,
// 用户访问该节点会因底层对象缺失而报错(表现为神秘 404)。实现方应将节点
// 软删除(不再出现在任何列表)并写安全日志。
//
// 注意:这里是"隔离"而不是"进回收站"。内容已被搬到 .quarantine/<nodeID>,
// 不可逆也不应可还原,因此不写 sc_recycle;实现方需自行回退属主配额,
// 否则 used_bytes 会被永久占用(回收站 Purge 那条退配额路径走不到)。
// 由外部注入(见 WithVirusScanQuarantiner),避免 tasks 包直接依赖 repository。
type VirusScanNodeQuarantiner interface {
	// QuarantineNode 将节点标记为已隔离(软删除 + 退配额 + 安全日志)。
	// 必须幂等:asynq 重试会重复调用。
	QuarantineNode(ctx context.Context, nodeID int64, virusName, storagePath string) error
}

// WithVirusScanQuarantiner 注入病毒隔离后的节点状态更新回调。
// 未注入时扫描流程仍会写隔离记录文件(见 quarantineRecordPath),但节点状态不会更新。
func WithVirusScanQuarantiner(q VirusScanNodeQuarantiner) VirusScanOption {
	return func(h *VirusScanHandler) {
		h.quarantine = q
	}
}

// VirusScanBlobRefCounter 统计 blob 的全部引用数(Unscoped 节点排除 excludeNodeID +
// 版本记录 + 回收站记录,**限定同一存储后端**),由 repository.RecycleRepository 提供实现。
//
// 隔离时必须先计数:hash 去重下同一 blob 可能被其他节点/版本/回收站记录引用,
// 命中病毒后直接物理删除源对象会让其他健康文件 404(随后被一致性扫描清节点、扣配额)。
//
// storageID 不可省略:同一内容寻址路径在不同后端上是两个不同对象,只按路径计数
// 会把另一后端的同名路径当成本后端的引用,导致隔离后源对象永不回收(存储泄漏)。
type VirusScanBlobRefCounter interface {
	CountBlobReferences(ctx context.Context, storageID, storagePath string, excludeNodeID int64) (int64, error)
}

// WithVirusScanBlobRefCounter 注入隔离删源前的 blob 引用计数依赖。
// 未注入时退化为旧行为(直接删源),建议始终注入。
func WithVirusScanBlobRefCounter(c VirusScanBlobRefCounter) VirusScanOption {
	return func(h *VirusScanHandler) {
		h.blobRefs = c
	}
}

// ProcessTask 实现 asynq.Handler 接口,处理病毒扫描任务。
func (h *VirusScanHandler) ProcessTask(ctx context.Context, t *asynq.Task) error {
	var p VirusScanPayload
	if err := json.Unmarshal(t.Payload(), &p); err != nil {
		return fmt.Errorf("virus_scan: unmarshal payload: %w", asynq.SkipRetry)
	}

	log := logger.L().With(zap.Int64("node_id", p.NodeID))

	// ClamAV 地址未配置,跳过扫描。
	if h.clamAddr == "" {
		log.Warn("virus_scan: clamav address not configured, skipping")
		return nil
	}

	// 获取存储后端。
	store, err := h.storageMgr.Get(p.StorageID)
	if err != nil {
		return fmt.Errorf("virus_scan: get storage %s: %w", p.StorageID, err)
	}

	// 重试闭环:上一次已判定为病毒(隔离记录文件已存在),说明隔离已(部分)完成。
	// 直接走收尾(幂等),不再重新扫描,也不因源文件已不在而反复重试耗尽。
	if h.quarantineRecordExists(ctx, store, p.NodeID) {
		log.Info("virus_scan: quarantine record found, finalizing (retry)")
		h.finalizeQuarantine(ctx, log, p.NodeID, p.StoragePath, h.readQuarantineVirusName(ctx, store, p.NodeID))
		return nil
	}

	// 读取文件内容。
	rc, _, err := store.Get(ctx, p.StoragePath)
	if err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			// 源文件已不在存储且无隔离记录:可能被并发清理,视为无需处理。
			// 视为"已隔离完成"直接成功,避免耗尽重试。
			log.Warn("virus_scan: source file not found, treating as already quarantined")
			h.finalizeQuarantine(ctx, log, p.NodeID, p.StoragePath, "")
			return nil
		}
		return fmt.Errorf("virus_scan: read file %s: %w", p.StoragePath, err)
	}
	defer rc.Close()

	// 通过 ClamAV INstream 协议流式扫描。
	infected, virusName, err := h.scanStream(ctx, rc)
	if err != nil {
		return fmt.Errorf("virus_scan: scan: %w", err)
	}

	if infected {
		log.Warn("virus_scan: threat detected, quarantining",
			zap.String("virus", virusName))

		// 移至隔离区(幂等)。
		quarantinePath := fmt.Sprintf(".quarantine/%d", p.NodeID)
		if err := h.moveToQuarantine(ctx, store, p.StorageID, p.NodeID, p.StoragePath, quarantinePath); err != nil {
			return fmt.Errorf("virus_scan: quarantine: %w", err)
		}

		// 写隔离记录文件:不依赖 DB,作为最小可用的"管理员可见"证据,
		// 同时供重试时判定"已隔离完成"。
		if err := h.writeQuarantineRecord(ctx, store, p.NodeID, virusName, p.StoragePath); err != nil {
			log.Warn("virus_scan: write quarantine record failed", zap.Error(err))
		}

		// 收尾:更新节点状态(已注入时)并通知用户。
		h.finalizeQuarantine(ctx, log, p.NodeID, p.StoragePath, virusName)

		log.Info("virus_scan: file quarantined", zap.String("path", quarantinePath))
	} else {
		log.Info("virus_scan: clean")
	}

	return nil
}

// finalizeQuarantine 隔离收尾:通知用户 + 更新节点状态(软删除 + 即时退配额 + 安全日志,不进回收站)。
//
// 两件事均为"尽力而为":通知失败仅告警(不返回错误),避免因邮件服务不可用导致
// 任务被无限重试;节点状态更新未注入回调时仅告警,隔离记录文件已能提供线索。
func (h *VirusScanHandler) finalizeQuarantine(ctx context.Context, log *zap.Logger, nodeID int64, storagePath, virusName string) {
	if virusName == "" {
		virusName = "unknown"
	}

	// 通知用户文件被检测到病毒并已隔离。
	if h.notify != nil {
		if err := h.notify.NotifyVirusDetected(ctx, nodeID, virusName); err != nil {
			log.Warn("virus_scan: notify user failed", zap.Error(err))
		}
	} else {
		log.Info("virus_scan: no notifier configured, skipping user notification")
	}

	// 更新节点状态:软删除 + 退配额,而非留下指向已删除存储对象的幽灵节点
	// 导致神秘 404。注意不进回收站 —— 内容已搬去 .quarantine/,不可还原。
	if h.quarantine != nil {
		if err := h.quarantine.QuarantineNode(ctx, nodeID, virusName, storagePath); err != nil {
			log.Warn("virus_scan: update node quarantine state failed", zap.Error(err))
		}
	} else {
		log.Warn("virus_scan: node quarantine hook not configured; node state not updated (quarantine record file written)")
	}
}

// =============================================================================
// ClamAV INstream 协议实现
// =============================================================================

// clamWriteTimeout ClamAV INstream 每次写入的截止时间(30s)。
// ClamAV 卡死/半开连接时避免写入永久阻塞。
const clamWriteTimeout = 30 * time.Second

// scanStream 通过 ClamAV INstream 协议扫描数据流。
//
// 协议格式:
//  1. 发送 "zINSTREAM\0" 命令。
//  2. 分块发送数据:每块前缀 4 字节大端长度 + 数据。
//  3. 发送 4 字节零长度标记结束。
//  4. 读取响应:"stream: OK" 或 "stream: <virus> FOUND"。
//
// 每次写入前设置 30s 写截止时间,防止对端无响应时 Write 永久阻塞。
//
// 返回值:
//   - infected:  是否检测到病毒
//   - virusName: 病毒名称(infected=true 时有效)
//   - err:       连接/IO 错误
func (h *VirusScanHandler) scanStream(ctx context.Context, r io.Reader) (infected bool, virusName string, err error) {
	d := net.Dialer{Timeout: 10 * time.Second}
	conn, err := d.DialContext(ctx, "tcp", h.clamAddr)
	if err != nil {
		return false, "", fmt.Errorf("connect clamav %s: %w", h.clamAddr, err)
	}
	defer conn.Close()

	// 发送 INstream 命令。
	if err := writeWithDeadline(conn, []byte("zINSTREAM\x00")); err != nil {
		return false, "", fmt.Errorf("write instream command: %w", err)
	}

	// 分块发送文件数据。
	buf := make([]byte, 64*1024) // 64KB 块
	for {
		n, readErr := r.Read(buf)
		if n > 0 {
			// 4 字节大端长度前缀。
			lenBuf := make([]byte, 4)
			binary.BigEndian.PutUint32(lenBuf, uint32(n))
			if err := writeWithDeadline(conn, lenBuf); err != nil {
				return false, "", fmt.Errorf("write chunk length: %w", err)
			}
			if err := writeWithDeadline(conn, buf[:n]); err != nil {
				return false, "", fmt.Errorf("write chunk data: %w", err)
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return false, "", fmt.Errorf("read stream: %w", readErr)
		}
	}

	// 发送零长度块表示结束。
	if err := writeWithDeadline(conn, []byte{0, 0, 0, 0}); err != nil {
		return false, "", fmt.Errorf("write end marker: %w", err)
	}

	// 读取 ClamAV 响应。
	//
	// 必须读到 NUL 终止符(或 EOF)为止:原实现只 Read 一次,响应被 TCP 分帧
	// 读到半截时 "FOUND"/"ERROR" 可能尚未到达,会被当作"无病毒"放行(fail-open)。
	result, err := readClamdReply(conn)
	if err != nil {
		return false, "", err
	}

	// ClamAV 响应格式:"stream: OK" / "stream: <virus> FOUND" / "stream: ... ERROR"
	if strings.Contains(result, "FOUND") {
		// 提取病毒名称:"stream: Eicar.Test.Signature FOUND" → "Eicar.Test.Signature"
		parts := strings.SplitN(result, ":", 2)
		if len(parts) == 2 {
			namePart := strings.TrimSpace(parts[1])
			namePart = strings.TrimSuffix(namePart, " FOUND")
			return true, namePart, nil
		}
		return true, "unknown", nil
	}
	if strings.Contains(result, "ERROR") {
		// 扫描未完成(如 INSTREAM size limit exceeded):返回错误触发重试,
		// 绝不能 fail-open 当作干净文件放行。
		return false, "", fmt.Errorf("clamav reported error: %s", result)
	}
	if !strings.Contains(result, "OK") {
		return false, "", fmt.Errorf("clamav unexpected reply: %q", result)
	}

	return false, "", nil
}

// clamdReplyMaxBytes 读取 clamd 响应的字节上限(响应为一行短文本)。
const clamdReplyMaxBytes = 4096

// readClamdReply 读取 clamd 的完整响应。
//
// `z` 前缀命令(如 zINSTREAM)的响应以 NUL 结尾,此处循环读到 NUL / EOF /
// 上限为止,每次读取都带截止时间,避免连接挂死或半包误判。
func readClamdReply(conn net.Conn) (string, error) {
	var buf bytes.Buffer
	tmp := make([]byte, 256)
	for buf.Len() < clamdReplyMaxBytes {
		if err := conn.SetReadDeadline(time.Now().Add(30 * time.Second)); err != nil {
			return "", fmt.Errorf("set read deadline: %w", err)
		}
		n, readErr := conn.Read(tmp)
		if n > 0 {
			if idx := bytes.IndexByte(tmp[:n], 0); idx >= 0 {
				buf.Write(tmp[:idx])
				return strings.TrimSpace(buf.String()), nil
			}
			buf.Write(tmp[:n])
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				// 对端关闭连接:以已读内容为准(缺失 OK/ERROR 时由调用方判为异常)
				return strings.TrimSpace(buf.String()), nil
			}
			return "", fmt.Errorf("read response: %w", readErr)
		}
	}
	return strings.TrimSpace(buf.String()), nil
}

// =============================================================================
// 辅助函数
// =============================================================================

// writeWithDeadline 在设置写截止时间后完成一次完整写入。
func writeWithDeadline(conn net.Conn, data []byte) error {
	if err := conn.SetWriteDeadline(time.Now().Add(clamWriteTimeout)); err != nil {
		return fmt.Errorf("set write deadline: %w", err)
	}
	_, err := conn.Write(data)
	return err
}

// moveToQuarantine 将文件从原路径移动到隔离区路径,幂等。
//
// 实现为:读取原文件 → 写入隔离区 → 解除对源 blob 的引用。幂等性保证:
//   - 隔离副本已存在:跳过 Put,直接处理源;
//   - 源文件已不在:视为上一次已完成隔离,直接成功;
//   - 删源失败(真实故障):返回错误触发重试;重试时因隔离副本已存在
//     (Stat 命中)而跳过 Put,仅重试删源,避免重复搬运与误删副本。
//
// 删源前做引用计数(nodeID 为本次隔离的节点 ID):hash 去重下同一 blob 可能
// 同时被其他节点/版本/回收站记录引用,只有计数归零才物理删除,否则保留 blob,
// 避免把其他健康文件的内容一并删掉。计数失败时保守保留(隔离副本已写下)。
func (h *VirusScanHandler) moveToQuarantine(ctx context.Context, store storage.Storage, storageID string, nodeID int64, srcPath, dstPath string) error {
	// 隔离副本已存在 → 直接处理源。
	if _, err := store.Stat(ctx, dstPath); err == nil {
		return h.deleteSourceIfUnreferenced(ctx, store, storageID, nodeID, srcPath)
	}

	rc, _, err := store.Get(ctx, srcPath)
	if err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			// 源文件已不在:可能上一次已完成隔离,视为成功。
			return nil
		}
		return fmt.Errorf("read source: %w", err)
	}
	defer rc.Close()

	if err := store.Put(ctx, dstPath, rc, -1, "application/octet-stream"); err != nil {
		return fmt.Errorf("write quarantine: %w", err)
	}

	return h.deleteSourceIfUnreferenced(ctx, store, storageID, nodeID, srcPath)
}

// deleteSourceIfUnreferenced 在引用计数归零时物理删除被隔离的源 blob。
// refs > 0(其他节点/版本/回收站仍引用)或计数失败时保留源 blob ——
// 隔离副本已写入 .quarantine/,用户侧节点会被软删除,保留源对象不影响隔离语义;
// 其他引用者各自的扫描任务(如已入队)会分别处理。
func (h *VirusScanHandler) deleteSourceIfUnreferenced(ctx context.Context, store storage.Storage, storageID string, nodeID int64, srcPath string) error {
	if h.blobRefs != nil {
		refs, err := h.blobRefs.CountBlobReferences(ctx, storageID, srcPath, nodeID)
		if err != nil {
			logger.Warn("virus_scan: count blob refs failed, keeping source blob",
				zap.Int64("node_id", nodeID), zap.String("path", srcPath), zap.Error(err))
			return nil
		}
		if refs > 0 {
			logger.Info("virus_scan: source blob still referenced, keeping it",
				zap.Int64("node_id", nodeID), zap.String("path", srcPath), zap.Int64("refs", refs))
			return nil
		}
	}
	if err := store.Delete(ctx, srcPath); err != nil && !errors.Is(err, storage.ErrNotFound) {
		// 删源失败:返回错误触发重试(重试将跳过 Put)。
		return fmt.Errorf("delete original: %w", err)
	}
	return nil
}

// quarantineRecordPath 返回病毒隔离记录文件路径(与隔离副本同前缀)。
func quarantineRecordPath(nodeID int64) string {
	return fmt.Sprintf(".quarantine/%d.json", nodeID)
}

// quarantineRecord 隔离记录内容,写入存储供管理员排查(不依赖 DB)。
type quarantineRecord struct {
	NodeID        int64  `json:"node_id"`
	Virus         string `json:"virus"`
	StoragePath   string `json:"storage_path"`
	QuarantinedAt string `json:"quarantined_at"`
}

// quarantineRecordExists 判断该节点是否已有隔离记录(重试收尾判定依据)。
func (h *VirusScanHandler) quarantineRecordExists(ctx context.Context, store storage.Storage, nodeID int64) bool {
	_, err := store.Stat(ctx, quarantineRecordPath(nodeID))
	return err == nil
}

// readQuarantineVirusName 读取隔离记录中的病毒名(失败返回空串,由调用方兜底)。
func (h *VirusScanHandler) readQuarantineVirusName(ctx context.Context, store storage.Storage, nodeID int64) string {
	rc, _, err := store.Get(ctx, quarantineRecordPath(nodeID))
	if err != nil {
		return ""
	}
	defer rc.Close()
	data, err := io.ReadAll(io.LimitReader(rc, 64*1024))
	if err != nil {
		return ""
	}
	var rec quarantineRecord
	if json.Unmarshal(data, &rec) != nil {
		return ""
	}
	return rec.Virus
}

// writeQuarantineRecord 写隔离记录文件。
func (h *VirusScanHandler) writeQuarantineRecord(ctx context.Context, store storage.Storage, nodeID int64, virusName, storagePath string) error {
	rec := quarantineRecord{
		NodeID:        nodeID,
		Virus:         virusName,
		StoragePath:   storagePath,
		QuarantinedAt: time.Now().UTC().Format(time.RFC3339),
	}
	data, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	return store.Put(ctx, quarantineRecordPath(nodeID), bytes.NewReader(data), int64(len(data)), "application/json")
}
