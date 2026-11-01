package scanner

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	gormlogger "gorm.io/gorm/logger"

	"scloud/internal/models"
	"scloud/internal/storage"
	"scloud/internal/storage/local"
)

// TestBlobGCScanner_Run_PurgesQuarantine 跑完整的 BlobGCScanner.Run(而非只调
// 钩子函数),验证"隔离区回收确实被接进了主流程"。
//
// 只测钩子函数是不够的:那样只能证明函数本身正确,证明不了 Run 真的会调它。
// 这里用真实的 sqlite + 真实的 local 存储后端跑一遍主流程。
func TestBlobGCScanner_Run_PurgesQuarantine(t *testing.T) {
	db, mgr, root := newBlobGCTestEnv(t)

	old := 40 * 24 * time.Hour
	putQuarantineFile(t, root, ".quarantine/3001", old)
	putQuarantineFile(t, root, ".quarantine/3001.json", old)
	putQuarantineFile(t, root, ".quarantine/3002", 1*time.Hour) // 未超期
	putQuarantineFile(t, root, ".quarantine/abc", old)          // 非白名单命名

	// blobs/ 下的一个**有引用**的 blob:验证隔离区回收没有干扰 BlobGC 原有的
	// 引用计数口径 —— 无引用的孤儿要照常回收(那是 BlobGC 的本职),
	// 有引用的必须留下。这里建节点引用它,所以预期是"留下"。
	putQuarantineFile(t, root, "blobs/ab/deadbeef", old)
	createReferencingNode(t, db, "blobs/ab/deadbeef")

	// 干跑:主流程同样不得改动任何文件
	dry := NewBlobGCScanner(db, mgr, 100, true, []string{"local1"}, 30)
	if err := dry.Run(context.Background()); err != nil {
		t.Fatalf("dry-run BlobGC 失败: %v", err)
	}
	for _, rel := range []string{".quarantine/3001", ".quarantine/3001.json", ".quarantine/3002", ".quarantine/abc", "blobs/ab/deadbeef"} {
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel))); err != nil {
			t.Errorf("dry-run 之后 %s 不应被删除", rel)
		}
	}

	// 实跑
	live := NewBlobGCScanner(db, mgr, 100, false, []string{"local1"}, 30)
	if err := live.Run(context.Background()); err != nil {
		t.Fatalf("BlobGC 失败: %v", err)
	}

	for _, rel := range []string{".quarantine/3001", ".quarantine/3001.json"} {
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel))); !os.IsNotExist(err) {
			t.Errorf("%s 应已被 BlobGC 主流程清除", rel)
		}
	}
	for _, rel := range []string{".quarantine/3002", ".quarantine/abc", "blobs/ab/deadbeef"} {
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel))); err != nil {
			t.Errorf("%s 不应被删除(越界删除)", rel)
		}
	}
}

// createReferencingNode 建一个引用指定 blob 的文件节点,使该 blob 落在
// BlobGC 的"被引用"集合里(referencedPaths 由 sc_nodes 的 storage_path 汇总)。
func createReferencingNode(t *testing.T, db *gorm.DB, storagePath string) {
	t.Helper()
	node := &models.Node{
		ID:        1,
		Name:      "kept.txt",
		Path:      "/kept.txt",
		IsDir:     false,
		StorageID: "local1",
		OwnerID:   1,
		SizeBytes: 1,
	}
	node.StoragePath = &storagePath
	if err := db.Create(node).Error; err != nil {
		t.Fatalf("创建引用节点失败: %v", err)
	}
}

// newBlobGCTestEnv 构造 BlobGC.Run 所需的最小环境:
// sqlite(含被引用的表)+ 经 storage.Manager 注册的一个 local 后端 + 真实 local 存储。
//
// 后端清单由构造参数 localBackendIDs 提供(config.yaml 的 storage 段,与
// storage.Manager 同源),Run 不读 sc_storage_backends。
func newBlobGCTestEnv(t *testing.T) (*gorm.DB, storage.Manager, string) {
	t.Helper()

	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{
		Logger: gormlogger.Default.LogMode(gormlogger.Silent),
	})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if err := db.AutoMigrate(
		&models.Node{}, &models.NodeVersion{}, &models.Recycle{}, &models.StorageBackend{},
	); err != nil {
		t.Fatalf("automigrate: %v", err)
	}

	root := t.TempDir()
	// local 驱动的构造参数是 path(见 local.go 的驱动工厂),storage.Manager 用
	// 同一份配置。
	//
	// 注意:**刻意不往 sc_storage_backends 写任何行** —— 那正是生产环境的真实
	// 状态(该表只有管理端 CRUD 在写,主流程不读)。旧实现从这张表枚举后端,
	// 于是在生产里 scanned=0、什么都不做;本用例空着表还能正常工作,才算证明
	// 后端清单已改由 config.yaml 提供。
	cfgJSON, err := json.Marshal(map[string]any{"path": root})
	if err != nil {
		t.Fatalf("marshal backend config: %v", err)
	}

	mgr := storage.NewManager("test-master-key")
	if err := mgr.Register(context.Background(), storage.BackendConfig{
		ID: "local1", Name: "本地存储", Driver: "local",
		Config: cfgJSON, MountPath: "/local1", Default: true,
	}); err != nil {
		t.Fatalf("注册存储后端失败: %v", err)
	}

	// 确认拿到的是 local 驱动(Run 内部按 storageID 取后端)
	st, err := mgr.Get("local1")
	if err != nil {
		t.Fatalf("按 storageID 取后端失败: %v", err)
	}
	if _, ok := st.(*local.LocalStorage); !ok {
		t.Fatalf("期望 local 驱动,实际 %T", st)
	}
	return db, mgr, root
}
