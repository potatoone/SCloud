package scanner

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"scloud/internal/storage/local"
)

// newLocalQuarantineStorage 在临时目录上构造一个真实的 local 存储后端。
//
// 用真实驱动而非 mock:隔离区回收的动作是**删除**,用 mock 只能证明代码路径被
// 走到,证明不了"真删对了文件、没删错文件"。local 驱动会做路径解析(resolve),
// 因此这个用例同时覆盖了"列举出来的相对路径能被正确回删"这一环。
func newLocalQuarantineStorage(t *testing.T) *local.LocalStorage {
	t.Helper()
	st, err := local.New(t.TempDir())
	if err != nil {
		t.Fatalf("构造 local 存储后端失败: %v", err)
	}
	return st
}

// putQuarantineFile 在存储根下写入一个文件,并把 mtime 设为 age 之前。
func putQuarantineFile(t *testing.T, root string, rel string, age time.Duration) {
	t.Helper()
	abs := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatalf("创建目录失败 %s: %v", rel, err)
	}
	if err := os.WriteFile(abs, []byte("x"), 0o644); err != nil {
		t.Fatalf("写入文件失败 %s: %v", rel, err)
	}
	mtime := time.Now().Add(-age)
	if err := os.Chtimes(abs, mtime, mtime); err != nil {
		t.Fatalf("设置 mtime 失败 %s: %v", rel, err)
	}
}

// TestGCQuarantineObjects_EndToEnd 端到端:真实磁盘上放一批文件,跑两遍
// (先 dry-run 再实跑),验证"该删的删了、不该删的一个没动"。
func TestGCQuarantineObjects_EndToEnd(t *testing.T) {
	st := newLocalQuarantineStorage(t)
	root := st.Root()
	const old = 40 * 24 * time.Hour

	// 应当被删除:超过保留期的隔离副本与其记录
	putQuarantineFile(t, root, ".quarantine/1001", old)
	putQuarantineFile(t, root, ".quarantine/1001.json", old)

	// 不应被删除:未超期 / 非白名单命名 / 子目录 / nodeID<=0 / 不在隔离区
	putQuarantineFile(t, root, ".quarantine/1002", 1*time.Hour) // 未超期
	putQuarantineFile(t, root, ".quarantine/abc", old)          // 非数字
	putQuarantineFile(t, root, ".quarantine/0", old)            // nodeID=0
	putQuarantineFile(t, root, ".quarantine/sub/1003", old)     // 子目录
	putQuarantineFile(t, root, "blobs/ab/deadbeef", old)        // 隔离区之外

	// ---- 第一轮:dry-run 不得改动任何文件 ----
	removed := gcQuarantineObjects(context.Background(), st, 30*24*time.Hour, true)
	if removed != 0 {
		t.Errorf("dry-run 返回删除数 %d,应为 0(不计数不删除)", removed)
	}
	for _, rel := range []string{
		".quarantine/1001", ".quarantine/1001.json", ".quarantine/1002",
		".quarantine/abc", ".quarantine/0", ".quarantine/sub/1003", "blobs/ab/deadbeef",
	} {
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel))); err != nil {
			t.Errorf("dry-run 之后 %s 不应被删除", rel)
		}
	}

	// ---- 第二轮:实跑 ----
	removed = gcQuarantineObjects(context.Background(), st, 30*24*time.Hour, false)
	if removed != 2 {
		t.Errorf("实跑删除数: got %d, want 2(仅 1001 与其 .json 记录)", removed)
	}

	gone := []string{".quarantine/1001", ".quarantine/1001.json"}
	kept := []string{
		".quarantine/1002", ".quarantine/abc", ".quarantine/0",
		".quarantine/sub/1003", "blobs/ab/deadbeef",
	}
	for _, rel := range gone {
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel))); !os.IsNotExist(err) {
			t.Errorf("%s 应已被清除", rel)
		}
	}
	for _, rel := range kept {
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel))); err != nil {
			t.Errorf("%s 不应被删除(越界删除)", rel)
		}
	}
}

// TestGCQuarantineObjects_RetentionClamp 保留期被钳到至少 24h。
//
// 防的是配置误填 0 / 极小值:若不钳制,刚隔离的样本会在同一轮扫描里被立刻清掉,
// 管理员还没来得及取证,证据就没了。
func TestGCQuarantineObjects_RetentionClamp(t *testing.T) {
	// 每个保留期取值用独立的存储后端:同一份样本被删掉后,
	// 下一轮再跑就没有可删的了(首版测试正是踩了这个坑)。
	for _, retention := range []time.Duration{time.Hour, 0, -time.Minute} {
		t.Run(retention.String(), func(t *testing.T) {
			st := newLocalQuarantineStorage(t)
			root := st.Root()

			putQuarantineFile(t, root, ".quarantine/2001", 2*time.Hour)  // 短于 24h 下限
			putQuarantineFile(t, root, ".quarantine/2002", 25*time.Hour) // 超过下限

			removed := gcQuarantineObjects(context.Background(), st, retention, false)
			if removed != 1 {
				t.Errorf("删除数: got %d, want 1(仅 25h 那个)", removed)
			}
			if _, err := os.Stat(filepath.Join(root, ".quarantine", "2001")); err != nil {
				t.Error("2h 的样本不应被删除(保留期应被钳到 24h)")
			}
			if _, err := os.Stat(filepath.Join(root, ".quarantine", "2002")); !os.IsNotExist(err) {
				t.Error(".quarantine/2002(25h)应已被清除")
			}
		})
	}
}

// TestGCQuarantineObjects_EmptyQuarantineDir 隔离区不存在/为空时不得报错。
// scloud-scanner 每次启动都会跑,绝大多数部署从未隔离过任何文件。
func TestGCQuarantineObjects_EmptyQuarantineDir(t *testing.T) {
	st := newLocalQuarantineStorage(t)
	if removed := gcQuarantineObjects(context.Background(), st, 30*24*time.Hour, false); removed != 0 {
		t.Errorf("空隔离区删除数: got %d, want 0", removed)
	}
}
