// Package storage 定义统一的存储抽象层接口。
// 此文件实现多后端管理器 Manager,按 storage_id 或路径前缀路由到对应驱动。
// 存储凭证使用 AES-GCM 加密存 DB,Manager 在构造驱动时解密注入。
package storage

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"scloud/internal/pkg/logger"
)

// ============================================================================
// BackendConfig — 后端配置(从 DB 或静态配置传入)
// ============================================================================

// BackendConfig 描述一个存储后端的配置。
// Config 为原始 JSON,敏感字段(accessKey/secretKey/password)已加密。
// Manager 在 Register 时解密并注入驱动构造函数。
type BackendConfig struct {
	ID        string          // 后端唯一标识
	Name      string          // 显示名称
	Driver    string          // local | s3 | webdav
	Config    json.RawMessage // 驱动特定配置 JSON(敏感字段已加密)
	MountPath string          // 挂载点路径,如 /local、/s3
	Default   bool            // 是否为默认后端
}

// ============================================================================
// DriverFactory — 驱动工厂注册机制
// ============================================================================

// DriverFactory 从解密后的配置 map 构造 Storage 实例。
// 各驱动包在 init() 中调用 RegisterDriver 注册自身工厂,
// 避免本包直接导入驱动包造成循环依赖(类似 database/sql 驱动注册)。
type DriverFactory func(ctx context.Context, cfg map[string]any) (Storage, error)

var (
	driverRegistry   = make(map[string]DriverFactory)
	driverRegistryMu sync.RWMutex
)

// RegisterDriver 注册一个驱动工厂,供各驱动包在 init() 中调用。
func RegisterDriver(name string, factory DriverFactory) {
	driverRegistryMu.Lock()
	defer driverRegistryMu.Unlock()
	driverRegistry[name] = factory
}

// getDriverFactory 获取已注册的驱动工厂。
func getDriverFactory(name string) (DriverFactory, bool) {
	driverRegistryMu.RLock()
	defer driverRegistryMu.RUnlock()
	f, ok := driverRegistry[name]
	return f, ok
}

// ============================================================================
// StorageManager — 多后端路由管理器
// ============================================================================

// StorageManager 实现 Manager 接口,持有 map[storageID]Storage,
// 按 storage_id 或路径前缀(挂载点)路由到对应驱动。
type StorageManager struct {
	drivers    map[string]Storage // storageID -> Storage
	mounts     map[string]Storage // mountPath -> Storage
	mountPaths []string           // 挂载点列表(按长度降序排列,用于最长前缀匹配)
	defaultID  string             // 默认后端 ID
	masterKey  []byte             // AES-GCM 主密钥(32 字节)
	mu         sync.RWMutex
}

// Compile-time assertion: StorageManager implements Manager interface.
var _ Manager = (*StorageManager)(nil)

// NewManager 创建一个空的多后端管理器。
// masterKey 为 AES-GCM 主密钥(从环境变量读取),用于解密后端凭证。
func NewManager(masterKey string) *StorageManager {
	return &StorageManager{
		drivers:   make(map[string]Storage),
		mounts:    make(map[string]Storage),
		masterKey: deriveKey(masterKey),
	}
}

// NewManagerWithBackends 创建管理器并注册一批后端。
func NewManagerWithBackends(ctx context.Context, masterKey string, backends []BackendConfig) (*StorageManager, error) {
	m := NewManager(masterKey)
	for _, b := range backends {
		if err := m.Register(ctx, b); err != nil {
			return nil, fmt.Errorf("storage: register backend %s: %w", b.ID, err)
		}
	}
	return m, nil
}

// Register 注册一个存储后端。
// 解密 Config 中的敏感字段,构造对应驱动实例,并加入路由表。
func (m *StorageManager) Register(ctx context.Context, b BackendConfig) error {
	if b.ID == "" {
		return ErrConfigInvalid
	}
	if b.Driver == "" {
		return fmt.Errorf("storage: backend %s: driver is empty: %w", b.ID, ErrConfigInvalid)
	}

	// 解密配置中的敏感字段。
	decryptedConfig, err := m.decryptConfig(b.Config, b.Driver)
	if err != nil {
		return fmt.Errorf("storage: backend %s: decrypt config: %w", b.ID, err)
	}

	// 构造驱动实例。
	driver, err := m.buildDriver(ctx, b.Driver, decryptedConfig)
	if err != nil {
		return fmt.Errorf("storage: backend %s: build driver: %w", b.ID, err)
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	// 注册到 drivers 表。
	m.drivers[b.ID] = driver

	// 注册到 mounts 表(如果有挂载点)。
	// 同一挂载点被多个后端注册时拒绝:否则后注册者会静默覆盖先注册者,
	// 使按路径前缀路由到非预期的后端(数据写入错误后端)。当前无运行期
	// "重载"路径(Register 仅在启动时按唯一 ID/MountPath 调用一次)。
	if b.MountPath != "" {
		mountPath := normalizeMountPath(b.MountPath)
		if _, ok := m.mounts[mountPath]; ok {
			return fmt.Errorf("storage: mount path %q already registered (backend %s): %w",
				mountPath, b.ID, ErrConfigInvalid)
		}
		m.mounts[mountPath] = driver
		// 重建挂载点排序列表(按长度降序)。
		m.rebuildMountPaths()
	}

	// 设置默认后端。
	if b.Default || m.defaultID == "" {
		m.defaultID = b.ID
	}

	return nil
}

// buildDriver 根据驱动类型和配置构造 Storage 实例。
// 使用注册的 DriverFactory,避免直接导入驱动包造成循环依赖。
func (m *StorageManager) buildDriver(ctx context.Context, driver string, cfg map[string]any) (Storage, error) {
	factory, ok := getDriverFactory(driver)
	if !ok {
		return nil, fmt.Errorf("%w: %s", ErrUnknownDriver, driver)
	}
	return factory(ctx, cfg)
}

// ============================================================================
// Manager 接口实现
// ============================================================================

// Get 按 storageID 获取对应的 Storage 实例。
func (m *StorageManager) Get(storageID string) (Storage, error) {
	m.mu.RLock()
	driver, ok := m.drivers[storageID]
	m.mu.RUnlock()
	if !ok {
		return nil, fmt.Errorf("%w: %s", ErrStorageNotRegistered, storageID)
	}
	return driver, nil
}

// Route 按挂载点路径前缀路由到对应的 Storage 实例。
// 采用最长前缀匹配;无匹配时返回默认后端(若存在)。
func (m *StorageManager) Route(path string) (Storage, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()

	// 最长前缀匹配。
	for _, mp := range m.mountPaths {
		if path == mp || strings.HasPrefix(path, mp+"/") {
			return m.mounts[mp], nil
		}
	}

	// 回退到默认后端。
	if m.defaultID != "" {
		if driver, ok := m.drivers[m.defaultID]; ok {
			return driver, nil
		}
	}

	return nil, fmt.Errorf("%w: %s", ErrRouteNotFound, path)
}

// CopyCross 跨存储复制:源 Get + 目标 Put 流式搬运。
func (m *StorageManager) CopyCross(ctx context.Context, srcStorageID, srcPath, dstStorageID, dstPath string) error {
	srcStorage, err := m.Get(srcStorageID)
	if err != nil {
		return err
	}
	dstStorage, err := m.Get(dstStorageID)
	if err != nil {
		return err
	}

	// 获取源对象信息和内容流。
	rc, info, err := srcStorage.Get(ctx, srcPath)
	if err != nil {
		return fmt.Errorf("storage: copycross source get: %w", err)
	}
	defer rc.Close()

	// 流式写入目标。
	size := int64(-1)
	mime := ""
	if info != nil {
		size = info.Size
		mime = info.MIME
	}
	if err := dstStorage.Put(ctx, dstPath, rc, size, mime); err != nil {
		return fmt.Errorf("storage: copycross dest put: %w", err)
	}
	return nil
}

// Default 返回默认存储后端。
func (m *StorageManager) Default() (Storage, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.defaultID == "" {
		return nil, ErrStorageNotRegistered
	}
	driver, ok := m.drivers[m.defaultID]
	if !ok {
		return nil, ErrStorageNotRegistered
	}
	return driver, nil
}

// StorageIDs 返回所有已注册的 storageID 列表。
func (m *StorageManager) StorageIDs() []string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	ids := make([]string, 0, len(m.drivers))
	for id := range m.drivers {
		ids = append(ids, id)
	}
	return ids
}

// MountPaths 返回所有已注册的挂载点路径列表。
func (m *StorageManager) MountPaths() []string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	result := make([]string, len(m.mountPaths))
	copy(result, m.mountPaths)
	return result
}

// ============================================================================
// 挂载点管理
// ============================================================================

// rebuildMountPaths 重建挂载点列表,按长度降序排列(最长前缀优先匹配)。
// 调用方需持有 m.mu 写锁。
func (m *StorageManager) rebuildMountPaths() {
	paths := make([]string, 0, len(m.mounts))
	for mp := range m.mounts {
		paths = append(paths, mp)
	}
	sort.Slice(paths, func(i, j int) bool {
		return len(paths[i]) > len(paths[j])
	})
	m.mountPaths = paths
}

// normalizeMountPath 规范化挂载点路径:确保以 / 开头,不以 / 结尾。
func normalizeMountPath(mp string) string {
	if mp == "" {
		return "/"
	}
	if !strings.HasPrefix(mp, "/") {
		mp = "/" + mp
	}
	return strings.TrimSuffix(mp, "/")
}

// ============================================================================
// 凭证解密(AES-GCM)
// ============================================================================

// sensitiveFields 各驱动需要解密的敏感字段名。
var sensitiveFields = map[string][]string{
	DriverLocal:  {},                         // local 无敏感字段
	DriverS3:     {"accessKey", "secretKey"}, // S3 的凭证
	DriverWebDAV: {"password"},               // WebDAV 的密码
}

// SensitiveFieldsForDriver 返回指定驱动的敏感字段列表(可能为空)。
// 供 admin 服务/处理器在加解密与 DTO 脱敏时统一引用,避免多处硬编码漂移。
func SensitiveFieldsForDriver(driver string) []string {
	return sensitiveFields[driver]
}

// decryptConfig 解密后端配置中的敏感字段。
// 输入为原始 JSON(敏感字段为 base64 编码的密文),
// 输出为解密后的配置 map。
func (m *StorageManager) decryptConfig(rawConfig json.RawMessage, driver string) (map[string]any, error) {
	var cfg map[string]any
	if err := json.Unmarshal(rawConfig, &cfg); err != nil {
		return nil, fmt.Errorf("parse config json: %w", err)
	}

	// 无主密钥时跳过解密(适用于无敏感字段的驱动)。
	if len(m.masterKey) == 0 {
		return cfg, nil
	}

	// 解密敏感字段。
	fields, ok := sensitiveFields[driver]
	if !ok {
		return cfg, nil
	}
	for _, field := range fields {
		val, exists := cfg[field]
		if !exists {
			continue
		}
		encrypted, ok := val.(string)
		if !ok {
			continue // 非字符串值,跳过(可能未加密)
		}
		// 尝试解密;失败时按明文处理(兼容未加密的历史数据)。
		// 必须留日志:主密钥轮换/密文损坏会静默降级,表现为"连接失败"而非
		// 明确的配置错误,没有日志几乎无法定位。
		plaintext, err := decryptValue(m.masterKey, encrypted)
		if err != nil {
			logger.S().Warnw("storage: decrypt backend credential failed, fallback to plaintext",
				"driver", driver, "field", field, "err", err)
			continue
		}
		cfg[field] = plaintext
	}
	return cfg, nil
}

// ============================================================================
// AES-GCM 加解密辅助函数
// ============================================================================

// deriveKey 从主密钥字符串派生 32 字节 AES-256 密钥(SHA-256)。
func deriveKey(masterKey string) []byte {
	if masterKey == "" {
		return nil
	}
	h := sha256.Sum256([]byte(masterKey))
	return h[:]
}

// decryptValue 使用 AES-GCM 解密 base64 编码的密文。
// 密文格式:base64(nonce[12] || ciphertext+tag)。
func decryptValue(key []byte, ciphertextB64 string) (string, error) {
	ciphertext, err := base64.StdEncoding.DecodeString(ciphertextB64)
	if err != nil {
		return "", fmt.Errorf("base64 decode: %w", err)
	}
	if len(ciphertext) < 12 {
		return "", errors.New("ciphertext too short")
	}

	block, err := aes.NewCipher(key)
	if err != nil {
		return "", fmt.Errorf("create cipher: %w", err)
	}

	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", fmt.Errorf("create gcm: %w", err)
	}

	nonce := ciphertext[:gcm.NonceSize()]
	plaintext, err := gcm.Open(nil, nonce, ciphertext[gcm.NonceSize():], nil)
	if err != nil {
		return "", fmt.Errorf("gcm decrypt: %w", err)
	}

	return string(plaintext), nil
}

// EncryptValue 使用 AES-GCM 加密明文,返回 base64 编码的密文。
// 供管理 API 在写入后端配置时调用。
func EncryptValue(masterKey, plaintext string) (string, error) {
	key := deriveKey(masterKey)
	if key == nil {
		return "", errors.New("master key is empty")
	}

	block, err := aes.NewCipher(key)
	if err != nil {
		return "", fmt.Errorf("create cipher: %w", err)
	}

	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", fmt.Errorf("create gcm: %w", err)
	}

	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", fmt.Errorf("generate nonce: %w", err)
	}
	// Seal 将密文追加到 nonce 之后,结果为 nonce || ciphertext+tag。
	ciphertext := gcm.Seal(nonce, nonce, []byte(plaintext), nil)
	return base64.StdEncoding.EncodeToString(ciphertext), nil
}

// ============================================================================
// 类型安全配置辅助函数(导出,供驱动包的 init() 工厂使用)
// ============================================================================

// GetString 从 map 中安全提取字符串值。
func GetString(m map[string]any, key string) string {
	if v, ok := m[key]; ok {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return ""
}

// GetBool 从 map 中安全提取布尔值。
func GetBool(m map[string]any, key string) bool {
	if v, ok := m[key]; ok {
		if b, ok := v.(bool); ok {
			return b
		}
	}
	return false
}

// ============================================================================
// 出站地址与本地根目录校验(供驱动构造函数调用)
// ============================================================================

// cloudMetadataHosts 云实例元数据服务地址:访问它们等价于把实例凭证
// (或至少是请求上下文中的凭证)提供给元数据服务,必须硬拒绝。
var cloudMetadataHosts = map[string]bool{
	"169.254.169.254":          true, // AWS/阿里云/腾讯云等通用链路本地地址
	"100.100.100.200":          true, // 阿里云
	"metadata.google.internal": true, // GCP
}

// CheckEndpointURL 校验存储后端的出站地址(S3 endpoint / WebDAV url)。
//
// 允许私网地址 —— 自托管 MinIO/NAS 是正常用法;但必须:
//   - 协议为 http/https 且 host 非空;
//   - 不是云实例元数据服务(否则管理员误配或被诱导配置后,SigV4 请求
//     与 Basic 凭据会被发往元数据地址,构成 SSRF + 凭证外发)。
func CheckEndpointURL(rawURL string) error {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return fmt.Errorf("storage: endpoint url 非法: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return errors.New("storage: endpoint url 必须为 http 或 https")
	}
	host := strings.ToLower(u.Hostname())
	if host == "" {
		return errors.New("storage: endpoint url 缺少 host")
	}
	if cloudMetadataHosts[host] {
		return fmt.Errorf("storage: endpoint %q 是云元数据地址,已拒绝", host)
	}
	return nil
}

// CheckLocalRoot 拒绝把本地存储根指向文件系统根或系统目录。
// 应用会在 root 下创建 blobs/.uploads/.thumbnails,并执行按路径前缀的
// 删除与清理;root 一旦指向系统目录,影响面不可控。
func CheckLocalRoot(absPath string) error {
	cleaned := filepath.Clean(absPath)
	if cleaned == string(filepath.Separator) {
		return errors.New("storage: 不允许把文件系统根作为本地存储根")
	}
	// Windows 盘符根:形如 "C:\"
	if len(cleaned) == 3 && cleaned[1] == ':' &&
		(cleaned[2] == '\\' || cleaned[2] == '/') {
		return fmt.Errorf("storage: 不允许把盘符根 %q 作为本地存储根", cleaned)
	}
	lower := strings.ToLower(cleaned)
	switch lower {
	case "/etc", "/usr", "/bin", "/sbin", "/boot", "/dev", "/proc", "/sys",
		`c:\windows`, `c:\program files`, `c:\program files (x86)`:
		return fmt.Errorf("storage: 不允许把系统目录 %q 作为本地存储根", cleaned)
	}
	return nil
}
