package service

import (
	"context"
	"errors"
	"sort"
	"testing"
	"time"

	"gorm.io/gorm"

	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/id"
	"scloud/internal/repository"
)

// ============================================================================
// Mock NodeRepository
// ============================================================================

type mockNodeRepo struct {
	nodes      map[string]*models.Node // path → node
	createErr  error
	findByPath func(path string) (*models.Node, error)
}

func newMockNodeRepo() *mockNodeRepo {
	return &mockNodeRepo{nodes: make(map[string]*models.Node)}
}

func (m *mockNodeRepo) FindByID(ctx context.Context, id int64) (*models.Node, error) {
	for _, n := range m.nodes {
		if n.ID == id {
			return n, nil
		}
	}
	return nil, gorm.ErrRecordNotFound
}
func (m *mockNodeRepo) FindByPath(ctx context.Context, path string) (*models.Node, error) {
	if m.findByPath != nil {
		return m.findByPath(path)
	}
	n, ok := m.nodes[path]
	if !ok {
		return nil, gorm.ErrRecordNotFound
	}
	return n, nil
}
func (m *mockNodeRepo) FindNearestACLAncestors(ctx context.Context, nodeIDs []int64, maxDepth int) (map[int64]int64, error) {
	return map[int64]int64{}, nil
}
func (m *mockNodeRepo) FindByIDs(ctx context.Context, ids []int64) ([]*models.Node, error) {
	want := make(map[int64]bool, len(ids))
	for _, id := range ids {
		want[id] = true
	}
	var nodes []*models.Node
	for _, n := range m.nodes {
		if want[n.ID] {
			nodes = append(nodes, n)
		}
	}
	return nodes, nil
}
func (m *mockNodeRepo) FindByParent(ctx context.Context, parentID *int64, opts repository.ListOptions) ([]*models.Node, int64, error) {
	var nodes []*models.Node
	for _, n := range m.nodes {
		if n.ParentID != nil && parentID != nil && *n.ParentID == *parentID {
			nodes = append(nodes, n)
		}
	}
	return nodes, int64(len(nodes)), nil
}
func (m *mockNodeRepo) FindBySha256(ctx context.Context, sha256 string, storageID string) (*models.Node, error) {
	return nil, gorm.ErrRecordNotFound
}
func (m *mockNodeRepo) FindChildrenDirs(ctx context.Context, parentID *int64) ([]*models.Node, error) {
	var dirs []*models.Node
	for _, n := range m.nodes {
		if n.IsDir && n.ParentID != nil && parentID != nil && *n.ParentID == *parentID {
			dirs = append(dirs, n)
		}
	}
	return dirs, nil
}
func (m *mockNodeRepo) HasChildDirsBatch(ctx context.Context, ids []int64) (map[int64]bool, error) {
	result := make(map[int64]bool)
	for _, n := range m.nodes {
		if n.IsDir && n.ParentID != nil {
			for _, id := range ids {
				if *n.ParentID == id {
					result[id] = true
				}
			}
		}
	}
	return result, nil
}
func (m *mockNodeRepo) FindByOwnerID(ctx context.Context, ownerID int64, opts repository.ListOptions) ([]*models.Node, int64, error) {
	var nodes []*models.Node
	for _, n := range m.nodes {
		if n.OwnerID == ownerID {
			nodes = append(nodes, n)
		}
	}
	return nodes, int64(len(nodes)), nil
}
func (m *mockNodeRepo) FindUpdatedSinceKeyset(ctx context.Context, since, afterUpdatedAt time.Time, afterID int64, limit int) ([]*models.Node, error) {
	return []*models.Node{}, nil
}

// FindDeletedSinceKeyset 补齐索引增量同步使用的接口方法(测试桩返回空集)。
func (m *mockNodeRepo) FindDeletedSinceKeyset(ctx context.Context, since, afterDeletedAt time.Time, afterID int64, limit int) ([]*models.Node, error) {
	return []*models.Node{}, nil
}

// AggregateUploadTrend 按天聚合上传量(stats 趋势图,测试桩按 created_at 分组)。
func (m *mockNodeRepo) AggregateUploadTrend(ctx context.Context, since time.Time) ([]repository.UploadTrendRow, error) {
	agg := make(map[string]repository.UploadTrendRow)
	for _, n := range m.nodes {
		if n.IsDir || n.CreatedAt.Before(since) {
			continue
		}
		day := n.CreatedAt.Format("2006-01-02")
		row := agg[day]
		row.Day = day
		row.Count++
		row.Bytes += n.SizeBytes
		agg[day] = row
	}
	days := make([]string, 0, len(agg))
	for d := range agg {
		days = append(days, d)
	}
	sort.Strings(days)
	rows := make([]repository.UploadTrendRow, 0, len(days))
	for _, d := range days {
		rows = append(rows, agg[d])
	}
	return rows, nil
}
func (m *mockNodeRepo) Create(ctx context.Context, n *models.Node) error {
	if m.createErr != nil {
		return m.createErr
	}
	if n.ID == 0 {
		n.ID = int64(len(m.nodes) + 1)
	}
	m.nodes[n.Path] = n
	return nil
}
func (m *mockNodeRepo) Update(ctx context.Context, n *models.Node) error {
	m.nodes[n.Path] = n
	return nil
}
func (m *mockNodeRepo) Delete(ctx context.Context, id int64) error         { return nil }
func (m *mockNodeRepo) BatchDelete(ctx context.Context, ids []int64) error { return nil }
func (m *mockNodeRepo) Restore(ctx context.Context, id int64) error        { return nil }
func (m *mockNodeRepo) HardDelete(ctx context.Context, id int64) error     { return nil }

// FindByIDUnscoped 补齐队友新增的接口方法(测试 mock 桩实现)。
func (m *mockNodeRepo) FindByIDUnscoped(ctx context.Context, id int64) (*models.Node, error) {
	return nil, gorm.ErrRecordNotFound
}
func (m *mockNodeRepo) CountByParent(ctx context.Context, parentID *int64) (int64, error) {
	var count int64
	for _, n := range m.nodes {
		if n.ParentID != nil && parentID != nil && *n.ParentID == *parentID {
			count++
		}
	}
	return count, nil
}
func (m *mockNodeRepo) SumSizeByParent(ctx context.Context, parentID *int64) (int64, error) {
	var sum int64
	for _, n := range m.nodes {
		if n.ParentID != nil && parentID != nil && *n.ParentID == *parentID {
			sum += n.SizeBytes
		}
	}
	return sum, nil
}

// ============================================================================
// 辅助：创建测试用 FileService（使用 admin 用户绕过权限）
// ============================================================================

func newTestFileService(nodeRepo *mockNodeRepo) *FileService {
	// PermissionService 对 admin 用户直接返回 nil（绕过），
	// 所以不需要完整的 ACL/Group repo
	permSvc := &PermissionService{
		nodeRepo:  nodeRepo,
		aclRepo:   nil,
		groupRepo: nil,
		redis:     nil,
		cacheTTL:  0,
	}
	return NewFileService(nodeRepo, permSvc)
}

func adminUser() *UserContext {
	return &UserContext{UserID: 1, Role: "admin"}
}

// ============================================================================
// List 测试 (FILE-001 ~ FILE-005)
// ============================================================================

// FILE-001: 正常列目录
func TestList_Success(t *testing.T) {
	id.Init(0)
	nodeRepo := newMockNodeRepo()
	parentID := int64(100)
	nodeRepo.nodes["/docs"] = &models.Node{ID: 100, Name: "docs", Path: "/docs", IsDir: true, OwnerID: 1, ParentID: nil}
	nodeRepo.nodes["/docs/file1.txt"] = &models.Node{ID: 1, Name: "file1.txt", Path: "/docs/file1.txt", ParentID: &parentID, OwnerID: 1, StorageID: "local"}
	nodeRepo.nodes["/docs/file2.txt"] = &models.Node{ID: 2, Name: "file2.txt", Path: "/docs/file2.txt", ParentID: &parentID, OwnerID: 1, StorageID: "local"}

	svc := newTestFileService(nodeRepo)
	result, err := svc.List(context.Background(), adminUser(), "/docs", repository.ListOptions{Page: 1, PageSize: 50})
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if result.Total != 2 {
		t.Errorf("Total: got %d, want 2", result.Total)
	}
	if len(result.Items) != 2 {
		t.Errorf("Items: got %d, want 2", len(result.Items))
	}
}

// FILE-004: 空目录
func TestList_EmptyDir(t *testing.T) {
	id.Init(0)
	nodeRepo := newMockNodeRepo()
	nodeRepo.nodes["/empty"] = &models.Node{ID: 200, Name: "empty", Path: "/empty", IsDir: true, OwnerID: 1}

	svc := newTestFileService(nodeRepo)
	result, err := svc.List(context.Background(), adminUser(), "/empty", repository.ListOptions{Page: 1, PageSize: 50})
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if result.Total != 0 {
		t.Errorf("Total: got %d, want 0", result.Total)
	}
	if len(result.Items) != 0 {
		t.Errorf("Items: got %d, want 0", len(result.Items))
	}
}

// FILE-009: Meta 路径不存在
func TestMeta_NotFound(t *testing.T) {
	id.Init(0)
	nodeRepo := newMockNodeRepo()
	svc := newTestFileService(nodeRepo)
	_, err := svc.Meta(context.Background(), adminUser(), "/nonexistent")
	if err == nil {
		t.Fatal("should return error for non-existent path")
	}
	if !errors.Is(err, response.ErrNotFound) {
		t.Errorf("expected ErrNotFound, got %v", err)
	}
}

// FILE-007: 文件元信息
func TestMeta_File(t *testing.T) {
	id.Init(0)
	nodeRepo := newMockNodeRepo()
	nodeRepo.nodes["/docs/report.pdf"] = &models.Node{
		ID: 1, Name: "report.pdf", Path: "/docs/report.pdf",
		IsDir: false, SizeBytes: 1024, OwnerID: 1, StorageID: "local",
	}

	svc := newTestFileService(nodeRepo)
	result, err := svc.Meta(context.Background(), adminUser(), "/docs/report.pdf")
	if err != nil {
		t.Fatalf("Meta: %v", err)
	}
	if result.Node.Name != "report.pdf" {
		t.Errorf("Name: got %s, want report.pdf", result.Node.Name)
	}
	if result.Node.IsDir {
		t.Error("should not be a directory")
	}
}

// FILE-008: 目录元信息
func TestMeta_Dir(t *testing.T) {
	id.Init(0)
	nodeRepo := newMockNodeRepo()
	nodeRepo.nodes["/docs"] = &models.Node{
		ID: 1, Name: "docs", Path: "/docs",
		IsDir: true, OwnerID: 1, StorageID: "local",
	}

	svc := newTestFileService(nodeRepo)
	result, err := svc.Meta(context.Background(), adminUser(), "/docs")
	if err != nil {
		t.Fatalf("Meta: %v", err)
	}
	if !result.Node.IsDir {
		t.Error("should be a directory")
	}
}

// ============================================================================
// Tree 测试 (FILE-006)
// ============================================================================

// FILE-006: 目录树惰性加载 — 只返回直接子目录
func TestTree_LazyLoad(t *testing.T) {
	id.Init(0)
	nodeRepo := newMockNodeRepo()
	parentID := int64(1)
	nodeRepo.nodes["/root"] = &models.Node{ID: 1, Name: "root", Path: "/root", IsDir: true, OwnerID: 1}
	nodeRepo.nodes["/root/subdir1"] = &models.Node{ID: 2, Name: "subdir1", Path: "/root/subdir1", IsDir: true, ParentID: &parentID, OwnerID: 1}
	nodeRepo.nodes["/root/file1.txt"] = &models.Node{ID: 3, Name: "file1.txt", Path: "/root/file1.txt", IsDir: false, ParentID: &parentID, OwnerID: 1}

	svc := newTestFileService(nodeRepo)
	dirs, err := svc.Tree(context.Background(), adminUser(), "/root")
	if err != nil {
		t.Fatalf("Tree: %v", err)
	}
	if len(dirs) != 1 {
		t.Fatalf("dirs count: got %d, want 1", len(dirs))
	}
	if dirs[0].Name != "subdir1" {
		t.Errorf("Name: got %s, want subdir1", dirs[0].Name)
	}
}

// ============================================================================
// Mkdir 测试 (FILE-010 ~ FILE-012)
// ============================================================================

// FILE-010: 新建目录
func TestMkdir_Success(t *testing.T) {
	id.Init(0)
	nodeRepo := newMockNodeRepo()
	nodeRepo.nodes["/parent"] = &models.Node{ID: 100, Name: "parent", Path: "/parent", IsDir: true, OwnerID: 1, StorageID: "local"}

	svc := newTestFileService(nodeRepo)
	node, err := svc.Mkdir(context.Background(), adminUser(), "/parent", "newdir")
	if err != nil {
		t.Fatalf("Mkdir: %v", err)
	}
	if node.Name != "newdir" {
		t.Errorf("Name: got %s, want newdir", node.Name)
	}
	if !node.IsDir {
		t.Error("should be a directory")
	}
	if node.Path != "/parent/newdir" {
		t.Errorf("Path: got %s, want /parent/newdir", node.Path)
	}
}

// FILE-012: 目录已存在
func TestMkdir_AlreadyExists(t *testing.T) {
	id.Init(0)
	nodeRepo := newMockNodeRepo()
	nodeRepo.nodes["/parent"] = &models.Node{ID: 100, Name: "parent", Path: "/parent", IsDir: true, OwnerID: 1, StorageID: "local"}
	nodeRepo.nodes["/parent/existing"] = &models.Node{ID: 101, Name: "existing", Path: "/parent/existing", IsDir: true, OwnerID: 1}

	svc := newTestFileService(nodeRepo)
	_, err := svc.Mkdir(context.Background(), adminUser(), "/parent", "existing")
	if err == nil {
		t.Fatal("should return error for existing directory")
	}
	if !errors.Is(err, response.ErrAlreadyExists) {
		t.Errorf("expected ErrAlreadyExists, got %v", err)
	}
}
